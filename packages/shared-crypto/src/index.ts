/**
 * @shadow-bazaar/shared-crypto
 *
 * SINGLE SOURCE OF TRUTH for every piece of off-chain cryptography in the
 * ShadowBazaar protocol (AGENTS.md Prime Directive #4). `contracts` tests,
 * `relayer` and `frontend` must import from here — never re-derive the math.
 *
 * Module map (implemented in Phase 1):
 *   - `e2ee.ts`        Deterministic HKDF-SHA256 key derivation + X25519/AES-256-GCM
 *   - `fairswap.ts`    Plaintext BMT, Keccak256-CTR node encryption, ciphertext Merkle
 *                      tree, fraud-proof payload generation
 *   - `stealth.ts`     EIP-5564 secp256k1 stealth meta-address, ECDH derivation,
 *                      ViewTag scanning, EIP-712 withdrawal signing
 *   - `poseidonTree.ts` Depth-16 incremental Poseidon tree mirroring the on-chain tree
 *   - `zkProver.ts`    Groth16 witness assembly + snarkjs proving + calldata encoding
 */

/** Protocol-wide constants that must stay byte-identical on-chain and off-chain. */

/** Depth of the review-commitment Poseidon Merkle tree (2^16 = 65,536 leaves). */
export const TREE_DEPTH = 16;

/** Number of historical roots kept in the on-chain ring buffer. */
export const ROOT_HISTORY_SIZE = 30;

/** BN254 scalar field modulus — every keccak-derived field element must be reduced mod this. */
export const SNARK_SCALAR_FIELD =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** Domain separator used to derive deterministic identity keys from an EIP-191 signature. */
export const IDENTITY_DERIVATION_DOMAIN = 'ShadowBazaar Identity Key Derivation v1';

/** Seed string for the Poseidon tree zero values: zeros[0] = keccak256(utf8) % SNARK_SCALAR_FIELD. */
export const POSEIDON_TREE_ZERO_SEED = 'shadowbazaar';

export const SHARED_CRYPTO_VERSION = '0.1.0';
