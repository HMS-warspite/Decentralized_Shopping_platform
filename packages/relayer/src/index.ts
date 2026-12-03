/**
 * @shadow-bazaar/relayer
 *
 * Stateless, untrusted gasless relay for the two privacy-critical write paths:
 *
 *   POST /api/relay/zk-review        -> ShadowBazaarCore.submitAnonymousReview
 *   POST /api/relay/stealth-withdraw -> StealthEscrowVault.withdrawWithSignature
 *   GET  /api/ipfs-dev/:cid          -> deterministic local IPFS stand-in
 *
 * Implemented in Phase 4 (Express + Zod + rate limiting + serialized nonce queue).
 * Every relayed call MUST be pre-flighted with `.staticCall()` before broadcast
 * (AGENTS.md §2.3), so a tampered rating or replayed signature costs zero gas.
 */

export const RELAYER_VERSION = '0.1.0';
