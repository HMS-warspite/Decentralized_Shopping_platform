import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as snarkjs from 'snarkjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PoseidonMerkleTree,
  SNARK_SCALAR_FIELD,
  buildReviewWitnessAsync,
  computeCommitment,
  computeNullifierHash,
  computeReviewCidHash,
  decodePublicSignals,
  generateReviewProof,
  toCircuitInput,
  verifyReviewProof,
  type GeneratedReviewProof,
  type Groth16Proof,
  type ReviewWitness,
} from '@shadow-bazaar/shared-crypto';

/**
 * End-to-end Groth16 tests for `AnonymousReview.circom`.
 *
 * Every test here runs the REAL circuit: the witness is computed by the
 * generated WASM, the proof is produced by snarkjs against the exported
 * `AnonymousReview_final.zkey`, and verification uses the exported
 * `verification_key.json`. Nothing is mocked.
 *
 * Run `pnpm --filter @shadow-bazaar/circuits build` first — these artifacts are
 * build outputs and are git-ignored.
 */

const PKG_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const WASM_PATH = resolve(PKG_DIR, 'artifacts', 'AnonymousReview.wasm');
const ZKEY_PATH = resolve(PKG_DIR, 'artifacts', 'AnonymousReview_final.zkey');
const VKEY_PATH = resolve(PKG_DIR, 'artifacts', 'verification_key.json');

// Fixed inputs => deterministic fixture (secrets are private witness values,
// so a fixed test vector leaks nothing).
const SECRET = 1234567890123456789012345678901234567890n;
const NULLIFIER = 987654321098765432109876543210987654321n;
const PRODUCT_ID = 42n;
const RATING = 5;
const REVIEW_CID = 'QmShadowBazaarAnonymousReviewPhase2TestCid';

/** Public signal indices, mirroring the circuit's declared order. */
const IDX_ROOT = 0;
const IDX_NULLIFIER_HASH = 1;
const IDX_PRODUCT_ID = 2;
const IDX_RATING = 3;
const IDX_REVIEW_CID_HASH = 4;

interface Fixture {
  vkey: unknown;
  tree: PoseidonMerkleTree;
  commitment: bigint;
  leafIndex: number;
  root: bigint;
  reviewCidHash: bigint;
  witness: ReviewWitness;
  proof: GeneratedReviewProof;
}

let fixture: Fixture;

/** Call the prover directly so we can bypass the TS-side input validation. */
async function proveRaw(input: Record<string, string | string[]>): Promise<{
  proof: Groth16Proof;
  publicSignals: string[];
}> {
  const result = await snarkjs.groth16.fullProve(input, WASM_PATH, ZKEY_PATH);
  return {
    proof: result.proof as unknown as Groth16Proof,
    publicSignals: result.publicSignals,
  };
}

beforeAll(async () => {
  for (const [label, path] of [
    ['wasm', WASM_PATH],
    ['zkey', ZKEY_PATH],
    ['verification key', VKEY_PATH],
  ] as const) {
    if (!existsSync(path)) {
      throw new Error(
        `missing circuit artifact (${label}): ${path}\n` +
          'Run `pnpm --filter @shadow-bazaar/circuits build` first.',
      );
    }
  }

  const vkey = JSON.parse(readFileSync(VKEY_PATH, 'utf8')) as unknown;

  const tree = await PoseidonMerkleTree.create(16);
  const commitment = await computeCommitment(SECRET, NULLIFIER, PRODUCT_ID);
  const leafIndex = tree.insert(commitment);

  // Add noise leaves so the proof exercises a non-trivial path (pathIndices != 0).
  tree.insert(await computeCommitment(1n, 2n, PRODUCT_ID));
  tree.insert(await computeCommitment(3n, 4n, PRODUCT_ID));

  const merkleProof = tree.getProof(leafIndex);
  const root = tree.getRoot();
  const reviewCidHash = computeReviewCidHash(REVIEW_CID);

  const witness = await buildReviewWitnessAsync({
    root,
    productId: PRODUCT_ID,
    rating: RATING,
    reviewCidHash,
    secret: SECRET,
    nullifier: NULLIFIER,
    pathElements: merkleProof.pathElements,
    pathIndices: merkleProof.pathIndices,
  });

  const proof = await generateReviewProof(witness, {
    wasmPath: WASM_PATH,
    zkeyPath: ZKEY_PATH,
  });

  fixture = { vkey, tree, commitment, leafIndex, root, reviewCidHash, witness, proof };
}, 300_000);

afterAll(() => {
  // snarkjs keeps a worker-backed bn128 curve instance alive; without this the
  // Vitest process hangs after the suite reports success.
  const g = globalThis as unknown as { curve_bn128?: { terminate?: () => void } };
  g.curve_bn128?.terminate?.();
});

describe('honest path', () => {
  it('generates a proof that verifies against the exported verification key', async () => {
    const valid = await verifyReviewProof(
      fixture.vkey,
      fixture.proof.publicSignals,
      fixture.proof.proof,
    );
    expect(valid).toBe(true);
  });

  it('exposes exactly the five public signals in the declared order', () => {
    const signals = fixture.proof.publicSignals;
    expect(signals).toHaveLength(5);

    expect(BigInt(signals[IDX_ROOT])).toBe(fixture.root);
    expect(BigInt(signals[IDX_NULLIFIER_HASH])).toBe(
      BigInt(fixture.witness.nullifierHash.toString()),
    );
    expect(BigInt(signals[IDX_PRODUCT_ID])).toBe(PRODUCT_ID);
    expect(Number(signals[IDX_RATING])).toBe(RATING);
    expect(BigInt(signals[IDX_REVIEW_CID_HASH])).toBe(fixture.reviewCidHash);
  });

  it('decodes the public signals through the shared helper', () => {
    const decoded = decodePublicSignals(fixture.proof.publicSignals);
    expect(decoded.root).toBe(fixture.root);
    expect(decoded.productId).toBe(PRODUCT_ID);
    expect(decoded.rating).toBe(RATING);
    expect(decoded.reviewCidHash).toBe(fixture.reviewCidHash);
  });

  it('produces Solidity-shaped calldata with the pi_b inner pairs swapped', () => {
    const { solidityProof, proof } = fixture.proof;

    expect(solidityProof.a).toEqual([proof.pi_a[0], proof.pi_a[1]]);
    expect(solidityProof.b).toEqual([
      [proof.pi_b[0][1], proof.pi_b[0][0]],
      [proof.pi_b[1][1], proof.pi_b[1][0]],
    ]);
    expect(solidityProof.c).toEqual([proof.pi_c[0], proof.pi_c[1]]);
  });

  it('keeps the leaf private: the commitment never appears in publicSignals', async () => {
    const commitmentHex = fixture.commitment.toString();
    expect(fixture.proof.publicSignals).not.toContain(commitmentHex);
    // The nullifier hash is public, but the raw nullifier must not be.
    expect(fixture.proof.publicSignals).not.toContain(NULLIFIER.toString());
  });
});

describe('right-subtree path (pathIndex = 1)', () => {
  // The main fixture inserts its commitment first (leaf index 0), so all 16
  // path indices are 0 and MerkleTreeChecker's "right child" branch would never
  // be exercised by an honest proof. Inserting five noise leaves first puts the
  // target at index 5 = 0b101, whose path contains both 0 and 1 bits.
  let mixedRoot: bigint;
  let mixedWitness: ReviewWitness;
  let mixedIndices: number[];

  beforeAll(async () => {
    const tree = await PoseidonMerkleTree.create(16);
    for (let i = 0; i < 5; i += 1) {
      tree.insert(await computeCommitment(BigInt(1_000 + i), BigInt(2_000 + i), PRODUCT_ID));
    }

    const commitment = await computeCommitment(SECRET, NULLIFIER, PRODUCT_ID);
    const leafIndex = tree.insert(commitment);
    expect(leafIndex).toBe(5);

    const merkleProof = tree.getProof(leafIndex);
    mixedRoot = tree.getRoot();
    mixedIndices = merkleProof.pathIndices;

    mixedWitness = await buildReviewWitnessAsync({
      root: mixedRoot,
      productId: PRODUCT_ID,
      rating: RATING,
      reviewCidHash: computeReviewCidHash(REVIEW_CID),
      secret: SECRET,
      nullifier: NULLIFIER,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });
  }, 120_000);

  it('builds a path containing both left and right siblings', () => {
    expect(mixedIndices.slice(0, 3)).toEqual([1, 0, 1]); // 5 = 0b101
    expect(mixedIndices).toContain(1);
    expect(mixedIndices).toContain(0);
  });

  it('proves and verifies an honest proof on the right-subtree branch', async () => {
    const proof = await generateReviewProof(mixedWitness, {
      wasmPath: WASM_PATH,
      zkeyPath: ZKEY_PATH,
    });

    await expect(
      verifyReviewProof(fixture.vkey, proof.publicSignals, proof.proof),
    ).resolves.toBe(true);
    expect(BigInt(proof.publicSignals[IDX_ROOT])).toBe(mixedRoot);
  }, 300_000);

  it('rejects a flipped right-branch index on that path', async () => {
    const flipped = [...mixedIndices];
    flipped[0] = 0; // the first sibling is on the right, so this bit must be 1

    await expect(
      proveRaw({ ...toCircuitInput(mixedWitness), pathIndices: flipped.map(String) }),
    ).rejects.toThrow();
  });
});

describe('rating range constraints (enforced inside the circuit)', () => {
  const baseInput = () => toCircuitInput(fixture.witness);

  it('rejects rating = 0 during witness generation', async () => {
    await expect(proveRaw({ ...baseInput(), rating: '0' })).rejects.toThrow();
  });

  it('rejects rating = 6 during witness generation', async () => {
    await expect(proveRaw({ ...baseInput(), rating: '6' })).rejects.toThrow();
  });

  it('rejects an out-of-band rating that would overflow the 8-bit comparator', async () => {
    // GreaterEqThan(8)/LessEqThan(8) decompose a 9-bit *difference*, so a value
    // above 2^8 - 1 cannot sneak through as a small number.
    await expect(proveRaw({ ...baseInput(), rating: '256' })).rejects.toThrow();
  });

  it('rejects rating = p - 1 (field wrap-around attempt)', async () => {
    // The near-p branch of LessEqThan(8) accepts p-250..p-1, but the gte check
    // reduces its difference to 257 (msb = 1) and rejects it. This is the case
    // that a naive `Num2Bits(8)` range check would have let through.
    const pMinusOne = (SNARK_SCALAR_FIELD - 1n).toString();
    await expect(proveRaw({ ...baseInput(), rating: pMinusOne })).rejects.toThrow();
  });

  it('accepts every rating in 1..5', async () => {
    for (const rating of ['1', '2', '3', '4', '5']) {
      const { proof, publicSignals } = await proveRaw({ ...baseInput(), rating });
      await expect(verifyReviewProof(fixture.vkey, publicSignals, proof)).resolves.toBe(true);
    }
  }, 300_000);
});

describe('relayer tampering (public signals)', () => {
  it('rejects a tampered rating', async () => {
    const tampered = [...fixture.proof.publicSignals];
    tampered[IDX_RATING] = '1'; // relayer downgrades a 5-star review

    await expect(
      verifyReviewProof(fixture.vkey, tampered, fixture.proof.proof),
    ).resolves.toBe(false);
  });

  it('rejects a tampered reviewCidHash', async () => {
    const tampered = [...fixture.proof.publicSignals];
    tampered[IDX_REVIEW_CID_HASH] = (
      BigInt(tampered[IDX_REVIEW_CID_HASH]) + 1n
    ).toString();

    await expect(
      verifyReviewProof(fixture.vkey, tampered, fixture.proof.proof),
    ).resolves.toBe(false);
  });

  it('rejects a tampered nullifierHash (replay with a different nullifier)', async () => {
    const tampered = [...fixture.proof.publicSignals];
    tampered[IDX_NULLIFIER_HASH] = (BigInt(tampered[IDX_NULLIFIER_HASH]) + 1n).toString();

    await expect(
      verifyReviewProof(fixture.vkey, tampered, fixture.proof.proof),
    ).resolves.toBe(false);
  });

  it('rejects a swapped root (proof for another tree)', async () => {
    const tampered = [...fixture.proof.publicSignals];
    tampered[IDX_ROOT] = (BigInt(tampered[IDX_ROOT]) + 1n).toString();

    await expect(
      verifyReviewProof(fixture.vkey, tampered, fixture.proof.proof),
    ).resolves.toBe(false);
  });

  it('rejects a swapped productId', async () => {
    const tampered = [...fixture.proof.publicSignals];
    tampered[IDX_PRODUCT_ID] = '43';

    await expect(
      verifyReviewProof(fixture.vkey, tampered, fixture.proof.proof),
    ).resolves.toBe(false);
  });
});

describe('invalid witness (circuit must refuse to prove)', () => {
  const baseInput = () => toCircuitInput(fixture.witness);

  it('rejects a forged nullifierHash', async () => {
    const wrong = (BigInt(fixture.witness.nullifierHash.toString()) + 1n).toString();
    await expect(proveRaw({ ...baseInput(), nullifierHash: wrong })).rejects.toThrow();
  });

  it('rejects a corrupted Merkle sibling', async () => {
    const input = baseInput();
    const pathElements = [...input.pathElements];
    pathElements[0] = (BigInt(pathElements[0]) + 1n).toString();

    await expect(proveRaw({ ...input, pathElements })).rejects.toThrow();
  });

  it('rejects a flipped path index', async () => {
    const input = baseInput();
    const pathIndices = [...input.pathIndices];
    pathIndices[0] = pathIndices[0] === '0' ? '1' : '0';

    await expect(proveRaw({ ...input, pathIndices })).rejects.toThrow();
  });

  it('rejects a leaf that is not in the tree', async () => {
    // Different secret => different commitment => not a member of the root.
    await expect(proveRaw({ ...baseInput(), secret: '999999' })).rejects.toThrow();
  });

  it('rejects a non-boolean path index', async () => {
    const input = baseInput();
    const pathIndices = [...input.pathIndices];
    pathIndices[2] = '2';

    await expect(proveRaw({ ...input, pathIndices })).rejects.toThrow();
  });
});

describe('nullifier semantics', () => {
  it('binds the nullifier hash to the product id', async () => {
    const otherProduct = await computeNullifierHash(NULLIFIER, PRODUCT_ID + 1n);
    expect(otherProduct).not.toBe(fixture.witness.nullifierHash);

    // A proof for product 42 cannot be replayed as product 43.
    const tampered = [...fixture.proof.publicSignals];
    tampered[IDX_PRODUCT_ID] = (PRODUCT_ID + 1n).toString();
    tampered[IDX_NULLIFIER_HASH] = otherProduct.toString();

    await expect(
      verifyReviewProof(fixture.vkey, tampered, fixture.proof.proof),
    ).resolves.toBe(false);
  });

  it('derives the nullifier hash deterministically from (nullifier, productId)', async () => {
    const again = await computeNullifierHash(NULLIFIER, PRODUCT_ID);
    expect(again).toBe(fixture.witness.nullifierHash);
  });
});
