/**
 * Protocol-wide constants that MUST stay byte-identical on-chain and off-chain.
 * Anything here is mirrored by `IncrementalPoseidonTree.sol`, `FairSwapVerifier.sol`
 * and `StealthEscrowVault.sol` — change them in one place only.
 */

/** Depth of the review-commitment Poseidon Merkle tree (2^16 = 65,536 leaves). */
export const TREE_DEPTH = 16;

/** Number of historical roots kept in the on-chain ring buffer. */
export const ROOT_HISTORY_SIZE = 30;

/** BN254 scalar field modulus — every keccak-derived field element is reduced mod this. */
export const SNARK_SCALAR_FIELD =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** secp256k1 group order `n`, used for stealth key scalar arithmetic. */
export const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** Domain separator for the deterministic identity-key derivation signature. */
export const IDENTITY_DERIVATION_DOMAIN = 'ShadowBazaar Identity Key Derivation v1';

/** Seed for the Poseidon tree zero values. */
export const POSEIDON_TREE_ZERO_SEED = 'shadowbazaar';

/** FairSwap chunk size in bytes (one leaf = one 32-byte chunk). */
export const BMT_CHUNK_SIZE = 32;

/** On-chain accepted plaintext tree depth range (`bmtDepth`). */
export const MIN_BMT_DEPTH = 1;
export const MAX_BMT_DEPTH = 16;

/** bytes32(0) — padding node / unused ciphertext index 0. */
export const ZERO_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000';

/** Groth16 public signal order for `AnonymousReview.circom` (must match the circuit). */
export const REVIEW_PUBLIC_SIGNAL_ORDER = [
  'root',
  'nullifierHash',
  'productId',
  'rating',
  'reviewCidHash',
] as const;

export const SHARED_CRYPTO_VERSION = '0.1.0';
