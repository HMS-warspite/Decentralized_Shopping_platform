/**
 * `LeafInserted` log decoding.
 *
 * `IncrementalPoseidonTree` emits
 *   `event LeafInserted(uint256 indexed leafIndex, uint256 leaf, uint256 root)`
 * so `log.data` is **64 bytes**: `leaf` followed by `root`. `leafIndex` lives in
 * `topics[1]` because it is indexed.
 *
 * Reading `BigInt(log.data)` (the obvious-looking one-liner) concatenates the two
 * words into a 512-bit number, so the rebuilt tree never matches the commitment
 * and the ZK page reports "receipt does not match any commitment" every time.
 * Decoding properly — and sorting by `leafIndex` rather than trusting the RPC's
 * ordering — is what makes the rebuilt tree byte-identical to the on-chain one.
 */

import { decodeEventLog, parseAbiItem, toEventSelector, type Hex } from 'viem';

/** The single event this module understands. */
export const LEAF_INSERTED_EVENT = parseAbiItem(
  'event LeafInserted(uint256 indexed leafIndex, uint256 leaf, uint256 root)',
);

/** topic0 of the event, derived from the ABI item (never hand-written). */
export const LEAF_INSERTED_TOPIC = toEventSelector(LEAF_INSERTED_EVENT);

/** Subset of an `eth_getLogs` result we need. */
export interface RawRpcLog {
  data: Hex;
  topics: readonly Hex[];
  blockNumber?: Hex;
  logIndex?: Hex;
}

/** One decoded insertion. */
export interface LeafRecord {
  leafIndex: number;
  leaf: bigint;
  root: bigint;
  blockNumber: number;
  logIndex: number;
}

function toNumber(value: Hex | undefined): number {
  if (!value) return 0;
  try {
    return Number(BigInt(value));
  } catch {
    return 0;
  }
}

/**
 * Decode every `LeafInserted` log and return them sorted by `leafIndex`.
 *
 * Malformed entries are skipped rather than thrown: one bad log from a reorg or
 * a proxy must not take down the whole review flow.
 */
export function parseLeafInsertedLogs(logs: readonly RawRpcLog[]): LeafRecord[] {
  const records: LeafRecord[] = [];

  for (const log of logs) {
    try {
      const decoded = decodeEventLog({
        abi: [LEAF_INSERTED_EVENT],
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });

      const args = decoded.args as unknown as { leafIndex: bigint; leaf: bigint; root: bigint };
      records.push({
        leafIndex: Number(args.leafIndex),
        leaf: args.leaf,
        root: args.root,
        blockNumber: toNumber(log.blockNumber),
        logIndex: toNumber(log.logIndex),
      });
    } catch {
      // Not a LeafInserted log (or a malformed one): ignore.
    }
  }

  // `leafIndex` is the authoritative position — RPC providers do not guarantee
  // ordering, and a reorg can deliver logs out of sequence.
  return records.sort((a, b) => a.leafIndex - b.leafIndex);
}

/** Just the leaves, in insertion order. */
export function leavesInOrder(records: readonly LeafRecord[]): bigint[] {
  return records.map((record) => record.leaf);
}
