/// <reference path="./vendor.d.ts" />

/**
 * @shadow-bazaar/shared-crypto
 *
 * SINGLE SOURCE OF TRUTH for every piece of off-chain cryptography in the
 * ShadowBazaar protocol (AGENTS.md Prime Directive #4). `contracts` tests,
 * `relayer` and `frontend` import from here — never re-derive the math.
 *
 *   constants    Protocol constants mirrored byte-for-byte on-chain
 *   e2ee         HKDF identity keys + X25519 / AES-256-GCM envelopes
 *   fairswap     Plaintext BMT, Keccak256-CTR nodes, ciphertext tree, fraud proofs
 *   stealth      EIP-5564 derivation, ViewTag scanning, EIP-712 withdrawals
 *   poseidonTree Depth-16 incremental tree mirroring IncrementalPoseidonTree.sol
 *   zkProver     Groth16 witness assembly + Solidity calldata encoding
 */

export * from './constants';
export * from './errors';
export * from './utils';
export * from './e2ee';
export * from './fairswap';
export * from './stealth';
export * from './poseidonTree';
export * from './zkProver';
