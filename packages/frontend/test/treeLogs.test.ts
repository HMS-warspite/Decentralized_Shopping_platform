/**
 * `LeafInserted` decoding.
 *
 * The regression this guards against is subtle and total: the event carries
 * `leaf` and `root` as two non-indexed words, so `log.data` is 64 bytes. Treating
 * it as one number produces a 512-bit value that never matches a commitment, and
 * the whole review flow fails with a confusing "receipt does not match" message.
 */

import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, size, type Hex } from 'viem';

import {
  LEAF_INSERTED_EVENT,
  LEAF_INSERTED_TOPIC,
  leavesInOrder,
  parseLeafInsertedLogs,
  type RawRpcLog,
} from '@/lib/treeLogs';

/** Build a realistic `eth_getLogs` entry for one insertion. */
function makeLog(leafIndex: bigint, leaf: bigint, root: bigint, block = 1, logIndex = 0): RawRpcLog {
  const topics = encodeEventTopics({
    abi: [LEAF_INSERTED_EVENT],
    eventName: 'LeafInserted',
    args: { leafIndex },
  }) as readonly Hex[];

  const data = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint256' }],
    [leaf, root],
  );

  return {
    topics,
    data,
    blockNumber: `0x${block.toString(16)}` as Hex,
    logIndex: `0x${logIndex.toString(16)}` as Hex,
  };
}

describe('parseLeafInsertedLogs', () => {
  it('decodes leaf and root from the 64-byte data payload', () => {
    const leaf = 0x1234_5678_9abc_def0n;
    const root = 0xfeed_face_dead_beefn;
    const log = makeLog(3n, leaf, root);

    // Guard the premise: data really is two words.
    expect(size(log.data)).toBe(64);

    const [record] = parseLeafInsertedLogs([log]);
    expect(record.leafIndex).toBe(3);
    expect(record.leaf).toBe(leaf);
    expect(record.root).toBe(root);
  });

  it('does not concatenate the two words into one 512-bit number', () => {
    const leaf = 1n;
    const root = 2n;
    const log = makeLog(0n, leaf, root);

    const [record] = parseLeafInsertedLogs([log]);

    // The naive `BigInt(log.data)` would produce (1 << 256) + 2.
    expect(record.leaf).toBe(1n);
    expect(record.root).toBe(2n);
    expect(record.leaf).not.toBe((1n << 256n) + 2n);
  });

  it('sorts by leafIndex regardless of RPC ordering', () => {
    const logs = [
      makeLog(2n, 30n, 0n, 3, 0),
      makeLog(0n, 10n, 0n, 1, 0),
      makeLog(1n, 20n, 0n, 2, 0),
    ];

    const records = parseLeafInsertedLogs(logs);

    expect(records.map((record) => record.leafIndex)).toEqual([0, 1, 2]);
    expect(leavesInOrder(records)).toEqual([10n, 20n, 30n]);
  });

  it('skips malformed logs instead of throwing', () => {
    const good = makeLog(0n, 42n, 7n);
    const bad: RawRpcLog = { data: '0x1234', topics: [] };

    const records = parseLeafInsertedLogs([bad, good]);

    expect(records).toHaveLength(1);
    expect(records[0].leaf).toBe(42n);
  });

  it('derives topic0 from the ABI item, not from a magic constant', () => {
    // keccak256("LeafInserted(uint256,uint256,uint256)")
    expect(LEAF_INSERTED_TOPIC).toBe(
      '0xcb249c8292372bd11f567786635483fca9e635030baafca55ff1a8940141d221',
    );
    expect(LEAF_INSERTED_TOPIC).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
