import { expect } from 'chai';
import { ethers } from 'hardhat';
import {
  PoseidonMerkleTree,
  SNARK_SCALAR_FIELD,
  STEALTH_WITHDRAWAL_TYPES,
  computeZeroHashes,
  deriveStealthAddress,
  encryptFile,
  generateStealthMetaAddress,
  getEncMerkleProof,
  getPoseidon,
  randomScalar,
  signStealthWithdrawalEIP712,
  stealthWithdrawalDomain,
} from '@shadow-bazaar/shared-crypto';
import { deployProtocol } from './helpers/protocol';

/**
 * Suite 0 — cross-language cryptographic parity.
 *
 * Before any business logic is tested, this suite proves at the byte level that
 * the Solidity primitives and `@shadow-bazaar/shared-crypto` agree exactly.
 * Every later test depends on this: if the tree roots or Poseidon constants
 * diverged, proofs would fail for reasons unrelated to the marketplace logic.
 */

const CHAIN_ID = 31337;

describe('CryptoParity — Solidity vs shared-crypto', () => {
  let poseidonLib: any;
  let tree: any;
  let harness: any;

  before(async () => {
    const [deployer] = await ethers.getSigners();

    poseidonLib = await (await ethers.getContractFactory('PoseidonT3')).deploy();
    await poseidonLib.waitForDeployment();

    tree = await (
      await ethers.getContractFactory('IncrementalPoseidonTree', {
        libraries: { PoseidonT3: await poseidonLib.getAddress() },
      })
    ).deploy();
    await tree.waitForDeployment();

    // Let the test account insert leaves directly (the core is not involved).
    await (await tree.setCore(deployer.address)).wait();

    harness = await (
      await ethers.getContractFactory('PoseidonHarness', {
        libraries: { PoseidonT3: await poseidonLib.getAddress() },
      })
    ).deploy(await tree.getAddress());
    await harness.waitForDeployment();
  });

  it('TC-PAR-01: Poseidon(2) matches the circomlib vector', async () => {
    const onChain = await harness.poseidon(1n, 2n);
    const offChain = (await getPoseidon())([1n, 2n]);

    expect(onChain).to.equal(7853200120776062878684798364095072458815029376092732009249414926327459813530n);
    expect(onChain).to.equal(offChain);
  });

  it('TC-PAR-02: all 17 zero hashes and the empty root match', async () => {
    const offChainZeros = await computeZeroHashes(16);

    for (let level = 0; level <= 16; level++) {
      expect(await harness.zeros(level), `zeros[${level}]`).to.equal(offChainZeros[level]);
    }

    const emptyTree = await PoseidonMerkleTree.create(16);
    expect(await tree.getLastRoot()).to.equal(emptyTree.getRoot());
    expect(await harness.zeroRoot()).to.equal(emptyTree.getRoot());
  });

  it('TC-PAR-03: roots stay identical across 10 sequential insertions', async () => {
    const offChain = await PoseidonMerkleTree.create(16);

    for (let i = 0; i < 10; i++) {
      // Random but canonical field element.
      const leaf = randomScalar(SNARK_SCALAR_FIELD);

      await (await tree.insert(leaf)).wait();
      offChain.insert(leaf);

      expect(await tree.getLastRoot(), `root after leaf ${i}`).to.equal(offChain.getRoot());
    }

    expect(await tree.nextIndex()).to.equal(10n);
  });

  it('TC-PAR-04: ciphertext Merkle proofs agree and reject a flipped bit', async () => {
    const key = ethers.keccak256(ethers.toUtf8Bytes('parity-bmt'));
    const file = Uint8Array.from({ length: 200 }, (_, i) => (i * 13 + 5) & 0xff);
    const { encrypted } = encryptFile(file, key);

    for (const index of [1, 2, 5, 15]) {
      const proof = getEncMerkleProof(encrypted, index);

      expect(
        await harness.verifyEncMerkleProof(
          index,
          encrypted.encNodes[index],
          proof.siblings,
          encrypted.encRoot,
          encrypted.depth,
        ),
        `proof for index ${index}`,
      ).to.equal(true);

      // Flip the lowest bit of the node: the proof must stop verifying.
      const flipped = ethers.toBeHex(BigInt(encrypted.encNodes[index]) ^ 1n, 32);
      expect(
        await harness.verifyEncMerkleProof(
          index,
          flipped,
          proof.siblings,
          encrypted.encRoot,
          encrypted.depth,
        ),
        `flipped node at index ${index}`,
      ).to.equal(false);
    }
  });

  it('TC-PAR-04b: on-chain node decryption matches the off-chain XOR keystream', async () => {
    const key = ethers.keccak256(ethers.toUtf8Bytes('parity-decrypt'));
    const file = Uint8Array.from({ length: 64 }, (_, i) => i);
    const { plaintext, encrypted } = encryptFile(file, key);

    for (let i = 1; i < encrypted.encNodes.length; i++) {
      expect(await harness.decryptNode(encrypted.encNodes[i], key, i)).to.equal(plaintext.nodes[i]);
    }
  });

  it('TC-PAR-05: EIP-712 domain separator and signature recovery align', async () => {
    const ctx = await deployProtocol();
    const { vault } = ctx;

    const meta = generateStealthMetaAddress(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`);
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey);

    const domain = stealthWithdrawalDomain(CHAIN_ID, await vault.getAddress());
    const payload = {
      stealthAddress: derived.stealthAddress,
      recipient: ethers.Wallet.createRandom().address,
      amount: 1n,
      relayerFee: 0n,
      nonce: 0n,
      deadline: 9_999_999_999n,
    };

    // A throwaway key stands in for the stealth key: the property under test is
    // that the contract hashes the SAME typed data that ethers does.
    const wallet = ethers.Wallet.createRandom();
    const signedPayload = { ...payload, stealthAddress: wallet.address };

    const signature = await wallet.signTypedData(
      domain,
      STEALTH_WITHDRAWAL_TYPES as any,
      signedPayload,
    );

    const onChainDigest = await vault.hashStealthWithdrawal(signedPayload);
    const offChainDigest = ethers.TypedDataEncoder.hash(
      domain,
      STEALTH_WITHDRAWAL_TYPES as any,
      signedPayload,
    );

    expect(onChainDigest).to.equal(offChainDigest);
    expect(ethers.recoverAddress(onChainDigest, signature)).to.equal(wallet.address);

    // The shared-crypto signer must produce the identical signature.
    const direct = await signStealthWithdrawalEIP712(wallet.privateKey, domain, signedPayload);
    expect(direct).to.equal(signature);
  });
});
