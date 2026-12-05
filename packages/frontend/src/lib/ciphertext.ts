/**
 * FairSwap ciphertext (de)serialisation.
 *
 * Split from `lib/bmt.ts` on purpose: this module is imported by the crypto
 * worker, so it must not touch `document` or any other DOM global.
 */

const ZERO_WORD = '0x' + '00'.repeat(32);

/** Bytes required to store a ciphertext tree of `nodeCount` nodes. */
export function bundleByteLength(nodeCount: number): number {
  return nodeCount * 32;
}

/** Concatenate `encNodes` (2N × 32 bytes) into the uploadable bundle. */
export function serializeEncNodes(encNodes: readonly string[]): Uint8Array {
  const out = new Uint8Array(encNodes.length * 32);
  for (let i = 0; i < encNodes.length; i += 1) {
    const word = encNodes[i].replace(/^0x/, '').padStart(64, '0');
    for (let byte = 0; byte < 32; byte += 1) {
      out[i * 32 + byte] = parseInt(word.slice(byte * 2, byte * 2 + 2), 16);
    }
  }
  return out;
}

/**
 * Split a downloaded bundle back into `encNodes`.
 *
 * Index 0 is reconstructed as the zero word: `encryptBMT` never writes anything
 * there (it is the unused slot of the 1-indexed heap), and `verifyDecryptedBMT`
 * expects the array to start with it.
 */
export function deserializeEncNodes(bytes: Uint8Array, nodeCount: number): string[] {
  if (bytes.byteLength < nodeCount * 32) {
    throw new Error(
      `ciphertext bundle is ${bytes.byteLength} bytes, expected at least ${nodeCount * 32}`,
    );
  }

  const nodes: string[] = [ZERO_WORD];
  for (let i = 1; i < nodeCount; i += 1) {
    let hex = '0x';
    for (let byte = 0; byte < 32; byte += 1) {
      hex += bytes[i * 32 + byte].toString(16).padStart(2, '0');
    }
    nodes.push(hex);
  }
  return nodes;
}

/**
 * `2^ceil(log2(ceil(len/32))) * 2` nodes, matching `buildPlaintextBMT`.
 *
 * The contract's `MIN_BMT_DEPTH` is 1, so a tiny file still produces a depth-1
 * tree (2 leaves, 4 nodes). Returning 2 for an empty file would desynchronise
 * the buyer's node count from the committed `bmtDepth`.
 */
export function nodeCountForFileLength(fileLength: number): number {
  const chunks = Math.max(1, Math.ceil(fileLength / 32));
  let leaves = 1;
  while (leaves < chunks) leaves *= 2;
  if (leaves < 2) leaves = 2;
  return leaves * 2;
}
