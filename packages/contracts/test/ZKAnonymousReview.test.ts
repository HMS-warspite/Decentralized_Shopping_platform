import { expect } from 'chai';
import { ethers } from 'hardhat';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PoseidonMerkleTree,
  buildReviewWitnessAsync,
  computeCommitment,
  computeNullifierHash,
  computeReviewCidHash,
  generateReviewProof,
  verifyReviewProof,
  type GeneratedReviewProof,
} from '@shadow-bazaar/shared-crypto';
import { deployProtocol } from './helpers/protocol';

/**
 * Innovation 2 — gasless anonymous ZK reviews, verified on-chain.
 *
 * Every test here submits a REAL Groth16 proof produced by the circuit built in
 * Phase 2 and verified by the deployed `Groth16Verifier`. Nothing is stubbed:
 * the proof is generated in-process by snarkjs, encoded into Solidity calldata,
 * and the EVM runs the pairing check.
 */

const CIRCUIT_DIR = resolve(__dirname, '../../circuits/artifacts');
const WASM_PATH = resolve(CIRCUIT_DIR, 'AnonymousReview.wasm');
const ZKEY_PATH = resolve(CIRCUIT_DIR, 'AnonymousReview_final.zkey');
const VKEY_PATH = resolve(CIRCUIT_DIR, 'verification_key.json');

const PRICE = ethers.parseEther('1');
const REVIEW_CID = 'QmShadowBazaarOnChainReviewPhase3';
const SECRET = 555111222333444555666777888999n;
const NULLIFIER = 999888777666555444333222111n;

describe('ZKAnonymousReview — real Groth16 proof on-chain', () => {
  let ctx: Awaited<ReturnType<typeof deployProtocol>>;
  let productId: bigint;
  let root: bigint;
  let proof: GeneratedReviewProof;
  let nullifierHash: bigint;

  before(async () => {
    for (const path of [WASM_PATH, ZKEY_PATH, VKEY_PATH]) {
      if (!existsSync(path)) {
        throw new Error(`missing circuit artifact: ${path}. Run pnpm --filter @shadow-bazaar/circuits build`);
      }
    }

    ctx = await deployProtocol();
    const { core, seller, buyer } = ctx;

    productId = 1n;
    await (await core.connect(seller).listPhysicalProduct(PRICE, 10, 'ipfs://product')).wait();

    // --- buyer completes a real order so the commitment enters the tree ----
    const commitment = await computeCommitment(SECRET, NULLIFIER, productId);
    const stealth = ethers.Wallet.createRandom().address;

    await (
      await core.connect(buyer).createPhysicalOrder(
        productId,
        stealth,
        `0x02${'1'.repeat(64)}`,
        0,
        ethers.zeroPadValue(ethers.toBeHex(commitment), 32),
        'ipfs://shipping',
        { value: PRICE + PRICE / 4n },
      )
    ).wait();

    await (await core.connect(seller).acceptPhysicalOrder(1, { value: PRICE })).wait();
    await (await core.connect(seller).markShipped(1, 'ipfs://proof')).wait();
    await (await core.connect(buyer).confirmDelivery(1)).wait();

    // --- rebuild the same tree off-chain and prove membership --------------
    root = await ctx.tree.getLastRoot();

    const offChain = await PoseidonMerkleTree.create(16);
    const leafIndex = offChain.insert(commitment);
    const merkleProof = offChain.getProof(leafIndex);

    // Cross-language parity: the browser-side tree and the Solidity tree must
    // produce the exact same root for the same insertion sequence.
    expect(offChain.getRoot()).to.equal(root, 'off-chain root != on-chain root');

    const reviewCidHash = computeReviewCidHash(REVIEW_CID);
    const witness = await buildReviewWitnessAsync({
      root,
      productId,
      rating: 5,
      reviewCidHash,
      secret: SECRET,
      nullifier: NULLIFIER,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    nullifierHash = witness.nullifierHash;
    proof = await generateReviewProof(witness, { wasmPath: WASM_PATH, zkeyPath: ZKEY_PATH });
  });

  after(() => {
    // snarkjs keeps a worker-backed curve instance alive.
    const g = globalThis as unknown as { curve_bn128?: { terminate?: () => void } };
    g.curve_bn128?.terminate?.();
  });

  it('produces a proof that the exported verification key accepts', async () => {
    const vkey = JSON.parse(readFileSync(VKEY_PATH, 'utf8'));
    expect(await verifyReviewProof(vkey, proof.publicSignals, proof.proof)).to.equal(true);
  });

  it('publishes the review on-chain and raises the seller reputation', async () => {
    const { core, relayer, seller } = ctx;
    const before = await ctx.engine.reputationScore(seller.address);

    const tx = await core
      .connect(relayer)
      .submitAnonymousReview(
        proof.solidityProof.a,
        proof.solidityProof.b,
        proof.solidityProof.c,
        root,
        nullifierHash,
        productId,
        proof.publicSignals[3],
        proof.publicSignals[4],
        REVIEW_CID,
      );

    await expect(tx).to.emit(core, 'AnonymousReviewSubmitted');

    // 5 stars => +15
    expect(await ctx.engine.reputationScore(seller.address)).to.equal(before + 15n);
    expect(await ctx.engine.reviewCount(seller.address)).to.equal(1n);
    expect(await core.reviewsByProduct(productId)).to.equal(1n);
  });

  it('blocks replaying the same nullifier', async () => {
    const { core, relayer } = ctx;

    await expect(
      core
        .connect(relayer)
        .submitAnonymousReview(
          proof.solidityProof.a,
          proof.solidityProof.b,
          proof.solidityProof.c,
          root,
          nullifierHash,
          productId,
          proof.publicSignals[3],
          proof.publicSignals[4],
          REVIEW_CID,
        ),
    ).to.be.revertedWithCustomError(core, 'NullifierAlreadyUsed');
  });

  it('rejects a relayer that tampers with the rating', async () => {
    // Fresh nullifier so the revert comes from proof verification, not replay.
    const other = await buildSecondProof();
    const { core, relayer } = ctx;

    await expect(
      core
        .connect(relayer)
        .submitAnonymousReview(
          other.proof.solidityProof.a,
          other.proof.solidityProof.b,
          other.proof.solidityProof.c,
          other.root,
          other.nullifierHash,
          productId,
          1n, // honest proof says 5
          other.proof.publicSignals[4],
          REVIEW_CID,
        ),
    ).to.be.revertedWithCustomError(core, 'InvalidProof');
  });

  it('rejects a swapped review CID hash at the cheap CID check', async () => {
    const other = await buildSecondProof();
    const { core, relayer } = ctx;

    // The core recomputes keccak256(reviewCid) and compares it with the proven
    // signal BEFORE running the pairing check, so a swapped hash is caught here
    // rather than in the verifier. The proof-level guarantee is asserted
    // separately below by calling the verifier directly.
    await expect(
      core
        .connect(relayer)
        .submitAnonymousReview(
          other.proof.solidityProof.a,
          other.proof.solidityProof.b,
          other.proof.solidityProof.c,
          other.root,
          other.nullifierHash,
          productId,
          other.proof.publicSignals[3],
          BigInt(other.proof.publicSignals[4]) + 1n,
          REVIEW_CID,
        ),
    ).to.be.revertedWithCustomError(core, 'ReviewCidMismatch');
  });

  it('has a verifier that returns false for a tampered reviewCidHash', async () => {
    const other = await buildSecondProof();
    const [rootS, nullifierHashS, productIdS, ratingS, cidHashS] = other.proof.publicSignals;

    // Honest statement verifies...
    expect(
      await ctx.verifier.verifyProof(
        other.proof.solidityProof.a,
        other.proof.solidityProof.b,
        other.proof.solidityProof.c,
        [rootS, nullifierHashS, productIdS, ratingS, cidHashS],
      ),
    ).to.equal(true);

    // ...and flipping a single bit of reviewCidHash breaks it. This is the
    // on-chain proof that the circuit's quadratic binding works: without it,
    // reviewCidHash would appear in no constraint, contribute nothing to the
    // verifier's input commitment, and remain freely mutable by a relayer.
    expect(
      await ctx.verifier.verifyProof(
        other.proof.solidityProof.a,
        other.proof.solidityProof.b,
        other.proof.solidityProof.c,
        [rootS, nullifierHashS, productIdS, ratingS, BigInt(cidHashS) + 1n],
      ),
    ).to.equal(false);
  });

  it('rejects a review body that does not match the proven CID hash', async () => {
    const other = await buildSecondProof();
    const { core, relayer } = ctx;

    await expect(
      core
        .connect(relayer)
        .submitAnonymousReview(
          other.proof.solidityProof.a,
          other.proof.solidityProof.b,
          other.proof.solidityProof.c,
          other.root,
          other.nullifierHash,
          productId,
          other.proof.publicSignals[3],
          other.proof.publicSignals[4],
          'QmTamperedReviewBody',
        ),
    ).to.be.revertedWithCustomError(core, 'ReviewCidMismatch');
  });

  it('rejects a proof against an unknown root', async () => {
    const other = await buildSecondProof();
    const { core, relayer } = ctx;

    await expect(
      core
        .connect(relayer)
        .submitAnonymousReview(
          other.proof.solidityProof.a,
          other.proof.solidityProof.b,
          other.proof.solidityProof.c,
          other.root + 1n,
          other.nullifierHash,
          productId,
          other.proof.publicSignals[3],
          other.proof.publicSignals[4],
          REVIEW_CID,
        ),
    ).to.be.revertedWithCustomError(core, 'UnknownRoot');
  });

  it('rejects an out-of-range rating before touching the verifier', async () => {
    const { core, relayer } = ctx;

    await expect(
      core
        .connect(relayer)
        .submitAnonymousReview(
          proof.solidityProof.a,
          proof.solidityProof.b,
          proof.solidityProof.c,
          root,
          12345n,
          productId,
          6n,
          proof.publicSignals[4],
          REVIEW_CID,
        ),
    ).to.be.revertedWithCustomError(core, 'InvalidRating');
  });

  /**
   * Builds an independent proof for a second purchase (unused nullifier).
   *
   * Memoised: every call would otherwise settle another order, growing the
   * on-chain tree while the rebuilt off-chain tree stayed at two leaves. All
   * three tampering tests revert before the nullifier is consumed, so a single
   * cached proof serves them all.
   */
  let secondProofCache: {
    proof: GeneratedReviewProof;
    root: bigint;
    nullifierHash: bigint;
  } | null = null;

  async function buildSecondProof() {
    if (secondProofCache) return secondProofCache;

    const { core, seller, buyer } = ctx;
    const secret = SECRET + 1n;
    const nullifier = NULLIFIER + 1n;

    const commitment = await computeCommitment(secret, nullifier, productId);
    const orderId = await core.nextOrderId();

    await (
      await core.connect(buyer).createPhysicalOrder(
        productId,
        ethers.Wallet.createRandom().address,
        `0x02${'2'.repeat(64)}`,
        0,
        ethers.zeroPadValue(ethers.toBeHex(commitment), 32),
        'ipfs://shipping2',
        { value: PRICE + PRICE / 4n },
      )
    ).wait();
    await (await core.connect(seller).acceptPhysicalOrder(orderId, {
      // The seller now has reputation, so collateral is no longer 100%.
      value: await core.previewCollateral(seller.address, PRICE),
    })).wait();
    await (await core.connect(seller).markShipped(orderId, 'ipfs://proof2')).wait();
    await (await core.connect(buyer).confirmDelivery(orderId)).wait();

    const newRoot = await ctx.tree.getLastRoot();

    // Rebuild the full off-chain tree (two leaves now) to get a valid path.
    const tree = await PoseidonMerkleTree.create(16);
    tree.insert(await computeCommitment(SECRET, NULLIFIER, productId));
    const index = tree.insert(commitment);
    const merkleProof = tree.getProof(index);
    expect(tree.getRoot()).to.equal(newRoot, 'off-chain root drift');

    const reviewCidHash = computeReviewCidHash(REVIEW_CID);
    const witness = await buildReviewWitnessAsync({
      root: newRoot,
      productId,
      rating: 5,
      reviewCidHash,
      secret,
      nullifier,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    const generated = await generateReviewProof(witness, {
      wasmPath: WASM_PATH,
      zkeyPath: ZKEY_PATH,
    });

    secondProofCache = {
      proof: generated,
      root: newRoot,
      nullifierHash: witness.nullifierHash,
    };
    return secondProofCache;
  }
});
