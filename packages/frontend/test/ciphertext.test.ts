/**
 * Ciphertext sizing.
 *
 * The buyer must reconstruct exactly the node array the seller committed to. The
 * contract enforces `MIN_BMT_DEPTH = 1`, so even a 10-byte file produces a depth-1
 * tree (2 leaves → 4 nodes). Getting this off by a factor of two makes
 * `verifyDecryptedBMT` reject an honest bundle.
 */

import { describe, expect, it } from 'vitest';

import { bundleByteLength, deserializeEncNodes, nodeCountForFileLength, serializeEncNodes } from '@/lib/ciphertext';

describe('nodeCountForFileLength', () => {
  it('matches the contract minimum depth for tiny files', () => {
    // 0 B / 10 B / 32 B all pad to a single leaf, then up to the 2-leaf minimum.
    expect(nodeCountForFileLength(0)).toBe(4);
    expect(nodeCountForFileLength(10)).toBe(4);
    expect(nodeCountForFileLength(32)).toBe(4);
  });

  it('doubles the leaf count once a second chunk appears', () => {
    expect(nodeCountForFileLength(33)).toBe(4);
    expect(nodeCountForFileLength(64)).toBe(4);
    expect(nodeCountForFileLength(65)).toBe(8);
  });

  it('always returns a power-of-two node count', () => {
    for (const size of [1, 32, 33, 100, 1024, 4096, 65_536, 1_048_576]) {
      const nodes = nodeCountForFileLength(size);
      expect(nodes % 2).toBe(0);
      expect(Number.isInteger(Math.log2(nodes / 2))).toBe(true);
    }
  });

  it('sizes the bundle at 32 bytes per node', () => {
    expect(bundleByteLength(nodeCountForFileLength(1024))).toBe(64 * 32);
  });
});

describe('encNodes (de)serialisation', () => {
  it('round-trips a tree, restoring the zero padding slot', () => {
    const nodes = [
      '0x' + '00'.repeat(32),
      '0x' + '11'.repeat(32),
      '0x' + '22'.repeat(32),
      '0x' + '33'.repeat(32),
    ];

    const bytes = serializeEncNodes(nodes);
    expect(bytes.byteLength).toBe(4 * 32);

    const restored = deserializeEncNodes(bytes, 4);
    expect(restored).toHaveLength(4);
    expect(restored[0]).toBe('0x' + '00'.repeat(32));
    expect(restored.slice(1)).toEqual(nodes.slice(1));
  });

  it('rejects a bundle shorter than the committed node count', () => {
    expect(() => deserializeEncNodes(new Uint8Array(32), 4)).toThrow(/expected at least/);
  });
});
