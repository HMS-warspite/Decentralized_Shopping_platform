import { describe, expect, it } from 'vitest';
import * as api from '../src';

/**
 * Guards the public surface of the package: `contracts` tests, the relayer and
 * the frontend all import from this barrel, so a missing export is a build break
 * downstream. Keep this list in sync with AGENTS.md Phase 1.
 */
describe('public API surface', () => {
  const expected = [
    // constants
    'TREE_DEPTH',
    'ROOT_HISTORY_SIZE',
    'SNARK_SCALAR_FIELD',
    'SECP256K1_ORDER',
    'IDENTITY_DERIVATION_DOMAIN',
    'POSEIDON_TREE_ZERO_SEED',
    'ZERO_HASH',
    'REVIEW_PUBLIC_SIGNAL_ORDER',
    // e2ee
    'buildIdentityMessage',
    'deriveIdentityKeys',
    'encryptJson',
    'decryptJson',
    'encryptShippingAddress',
    'decryptShippingAddress',
    // fairswap
    'buildPlaintextBMT',
    'encryptBMT',
    'decryptNode',
    'getEncMerkleProof',
    'verifyEncMerkleProof',
    'verifyDecryptedBMT',
    // stealth
    'generateStealthMetaAddress',
    'deriveStealthAddress',
    'scanAndRecoverStealthKey',
    'scanWithStats',
    'signStealthWithdrawalEIP712',
    'recoverStealthWithdrawalSigner',
    'STEALTH_WITHDRAWAL_TYPES',
    // poseidon tree
    'PoseidonMerkleTree',
    'getPoseidon',
    'computeZeroHashes',
    'buildPoseidonTree',
    // zk prover
    'generateReviewSecrets',
    'computeCommitment',
    'computeNullifierHash',
    'computeReviewCidHash',
    'buildReviewWitness',
    'buildReviewWitnessAsync',
    'toCircuitInput',
    'toSolidityProof',
    'decodePublicSignals',
    'encodePublicSignals',
    // errors
    'CryptoError',
  ] as const;

  it.each(expected)('exports %s', (name) => {
    expect(api).toHaveProperty(name);
    expect((api as unknown as Record<string, unknown>)[name]).toBeDefined();
  });

  it('keeps the canonical protocol constants stable', () => {
    expect(api.TREE_DEPTH).toBe(16);
    expect(api.ROOT_HISTORY_SIZE).toBe(30);
    expect(api.SNARK_SCALAR_FIELD).toBe(
      21888242871839275222246405745257275088548364400416034343698204186575808495617n,
    );
    expect(api.SECP256K1_ORDER).toBe(
      0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
    );
    expect(api.REVIEW_PUBLIC_SIGNAL_ORDER).toEqual([
      'root',
      'nullifierHash',
      'productId',
      'rating',
      'reviewCidHash',
    ]);
  });
});
