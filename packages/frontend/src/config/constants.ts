/**
 * Protocol constants mirrored from the contracts (read-only copies).
 *
 * Anything that can change on-chain (timeouts, fees) is still read from the
 * contract at runtime; these are the values the UI needs to render *before* a
 * read resolves, plus hard caps that only exist client-side.
 */

/**
 * Buyer honesty deposit on the physical track: 25% of the price.
 *
 * 2_500 bps = 25%. (The value used to read `250`, i.e. 2.5%, which made every
 * "you pay" figure in the UI wrong by an order of magnitude.)
 */
export const BUYER_DEPOSIT_BPS = 2_500n;

/** Basis-point denominator used by the collateral curve. */
export const BPS_DENOMINATOR = 10_000n;

/** Minimum collateral ratio (floor of the dynamic curve). */
export const ALPHA_MIN_BPS = 2_000;

/** Reputation at which the curve reaches the floor. */
export const REPUTATION_FLOOR = 207;

/**
 * Listing cap for the demo.
 *
 * A digital listing uploads the *ciphertext tree* (2N 32-byte nodes) next to the
 * file. A 1 MiB file pads to 32 768 leaves => 65 536 nodes => 2 MiB of bundle,
 * which still fits the relayer's 5 MiB offline store. Above that the upload is
 * rejected by the store rather than silently truncated.
 */
export const MAX_LISTING_BYTES = 1024 * 1024;

/** Circuit artifacts served from `public/zk/` (synced by `predev` / `prebuild`). */
export const ZK_WASM_URL = `${import.meta.env.BASE_URL}zk/AnonymousReview.wasm`;
export const ZK_ZKEY_URL = `${import.meta.env.BASE_URL}zk/AnonymousReview_final.zkey`;

/** Chunk size of the FairSwap BMT (one 32-byte word per leaf). */
export const BMT_CHUNK_SIZE = 32;

/** Reputation deltas, mirroring `ReputationEngine.applyRating`. */
export const RATING_DELTA: Record<number, number> = {
  1: -30,
  2: -15,
  3: 0,
  4: 8,
  5: 15,
};

/** Review ratings offered by the UI. */
export const RATINGS = [1, 2, 3, 4, 5] as const;

/** Polling interval for chain reads (ms). */
export const REFETCH_INTERVAL = 4_000;
