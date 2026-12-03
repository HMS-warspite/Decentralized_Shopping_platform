import { hexlify, keccak256 } from 'ethers';
import {
  BMT_CHUNK_SIZE,
  MAX_BMT_DEPTH,
  MIN_BMT_DEPTH,
  ZERO_HASH,
} from './constants';
import { CryptoError } from './errors';
import { bigIntToHex32, keccakHex, xorHex } from './utils';

/**
 * FairSwap: optimistic digital delivery over an *encrypted* binary Merkle tree.
 *
 * Layout is strictly 1-indexed heap (AGENTS.md §2.1):
 *   - index `1`            : root  (`plainRoot`)
 *   - index `2i`, `2i + 1` : children of node `i`
 *   - indices `N..2N-1`    : leaves, `N = 2^depth`
 *   - index `0`            : unused in the plaintext tree
 *
 * Every node — including internal ones — is encrypted with a keystream derived
 * from the symmetric key, so a lying seller cannot commit a `plainRoot` that is
 * unrelated to the file: the break is always localisable to one node triple.
 */

export interface PlaintextBMT {
  depth: number;
  /** Number of leaves, `N = 2^depth`. */
  leafCount: number;
  /** `2N` entries; index 0 is unused padding, indices 1..2N-1 are the tree. */
  nodes: string[];
  /** `nodes[1]` — the committed plaintext root. */
  plainRoot: string;
  /** Original file length in bytes (needed to strip chunk padding). */
  fileLength: number;
}

export interface EncryptedBMT {
  depth: number;
  leafCount: number;
  /** `2N` ciphertext nodes; index 0 is `bytes32(0)` padding. */
  encNodes: string[];
  /** Root of the ciphertext Merkle tree over indices 0..2N-1. */
  encRoot: string;
  /** `keccak256(key)` — committed on-chain so the key can be verified on reveal. */
  keyHash: string;
  /** Height of the ciphertext tree = `depth + 1`. */
  outerDepth: number;
  /** Ciphertext Merkle tree levels, `levels[0]` being the hashed leaves. */
  levels: string[][];
}

export interface EncMerkleProof {
  index: number;
  siblings: string[];
  root: string;
}

/** Case 1 — the decrypted root does not match the committed `plainRoot`. */
export interface RootFraudProof {
  encRoot: string;
  index: number;
  encNode: string;
  siblings: string[];
}

/** Case 2 — a decrypted internal node does not hash its decrypted children. */
export interface NodeFraudProof {
  encRoot: string;
  parentIndex: number;
  parentNode: string;
  leftNode: string;
  rightNode: string;
  parentSiblings: string[];
  leftSiblings: string[];
  rightSiblings: string[];
}

export type FairSwapVerification =
  | { valid: true; plainNodes: string[]; fileBytes: Uint8Array }
  | { valid: false; fraudType: 'ROOT'; reason: string; proof: RootFraudProof }
  | { valid: false; fraudType: 'NODE'; reason: string; proof: NodeFraudProof };

export interface EncryptBMTOptions {
  /**
   * Demo/attack switch: corrupt exactly this plaintext node before encryption,
   * WITHOUT recomputing its ancestors. Simulates a seller who commits a tree
   * that does not hash correctly (`1` => root fraud, `2..N-1` => node fraud).
   */
  tamperIndex?: number;
}

export interface VerifyBMTOptions {
  /** Expected ciphertext root; guards against being handed an unrelated bundle. */
  expectedEncRoot?: string;
  /** Trim trailing chunk padding when reconstructing the file. */
  expectedFileLength?: number;
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

/** Step 1 — chunk the file into 32-byte leaves and build the plaintext tree. */
export function buildPlaintextBMT(fileBytes: Uint8Array): PlaintextBMT {
  const chunkCount = Math.max(1, Math.ceil(fileBytes.length / BMT_CHUNK_SIZE));

  let leafCount = 1;
  while (leafCount < chunkCount) leafCount <<= 1;
  // `bmtDepth >= 1` is enforced on-chain, so a single-chunk file is padded to 2 leaves.
  if (leafCount < 2) leafCount = 2;

  const depth = Math.log2(leafCount);
  if (depth < MIN_BMT_DEPTH || depth > MAX_BMT_DEPTH) {
    throw new CryptoError(
      'BMT_DEPTH_OUT_OF_RANGE',
      `tree depth ${depth} outside [${MIN_BMT_DEPTH}, ${MAX_BMT_DEPTH}]`,
    );
  }

  const nodes = new Array<string>(2 * leafCount).fill(ZERO_HASH);

  for (let j = 0; j < leafCount; j += 1) {
    const chunk = new Uint8Array(BMT_CHUNK_SIZE);
    const start = j * BMT_CHUNK_SIZE;
    chunk.set(fileBytes.subarray(start, Math.min(start + BMT_CHUNK_SIZE, fileBytes.length)));
    nodes[leafCount + j] = hexlify(chunk);
  }

  for (let i = leafCount - 1; i >= 1; i -= 1) {
    nodes[i] = keccakHex([nodes[2 * i], nodes[2 * i + 1]]);
  }

  return { depth, leafCount, nodes, plainRoot: nodes[1], fileLength: fileBytes.length };
}

/** Build the ciphertext Merkle tree over `E[0..2N-1]` (index 0 is padding). */
function buildOuterTree(encNodes: string[]): {
  levels: string[][];
  encRoot: string;
  outerDepth: number;
} {
  if (encNodes.length < 2 || encNodes.length % 2 !== 0 || !isPowerOfTwo(encNodes.length)) {
    throw new CryptoError(
      'INVALID_ARGUMENT',
      `ciphertext node array length must be 2N (power of two), received ${encNodes.length}`,
    );
  }

  // Leaf hash binds the index to prevent second-preimage / leaf-swap attacks.
  const leaves = encNodes.map((node, index) => keccakHex([bigIntToHex32(BigInt(index)), node]));

  const levels: string[][] = [leaves];
  while (levels[levels.length - 1].length > 1) {
    const previous = levels[levels.length - 1];
    const next: string[] = [];
    for (let i = 0; i < previous.length; i += 2) {
      next.push(keccakHex([previous[i], previous[i + 1]]));
    }
    levels.push(next);
  }

  return {
    levels,
    encRoot: levels[levels.length - 1][0],
    outerDepth: levels.length - 1,
  };
}

export function computeKeyHash(key: string): string {
  assertKey(key);
  return keccakHex([key]);
}

function assertKey(key: string): void {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new CryptoError('INVALID_KEY', 'FairSwap symmetric key must be 32 bytes of hex');
  }
}

/** Step 2 — Keccak256-CTR encrypt every node, then commit to the ciphertext tree. */
export function encryptBMT(
  plainNodes: string[],
  key: string,
  options: EncryptBMTOptions = {},
): EncryptedBMT {
  assertKey(key);
  if (plainNodes.length < 2 || plainNodes.length % 2 !== 0) {
    throw new CryptoError(
      'INVALID_ARGUMENT',
      `plaintext node array length must be 2N, received ${plainNodes.length}`,
    );
  }

  const nodeCount = plainNodes.length;
  const leafCount = nodeCount / 2;
  const depth = Math.log2(leafCount);

  const encNodes = new Array<string>(nodeCount).fill(ZERO_HASH);

  for (let i = 1; i < nodeCount; i += 1) {
    let plainNode = plainNodes[i];
    if (options.tamperIndex === i) {
      // Deterministic corruption — keeps the attack reproducible in tests/demos.
      plainNode = keccakHex([plainNode, '0xdeadbeef']);
    }
    const keystream = keccakHex([key, bigIntToHex32(BigInt(i))]);
    encNodes[i] = xorHex(plainNode, keystream);
  }

  const { levels, encRoot, outerDepth } = buildOuterTree(encNodes);

  return {
    depth,
    leafCount,
    encNodes,
    encRoot,
    keyHash: keccakHex([key]),
    outerDepth,
    levels,
  };
}

/** Decrypt a single ciphertext node: `V[i] = E[i] XOR keccak256(key, i)`. */
export function decryptNode(encNode: string, key: string, index: number): string {
  assertKey(key);
  return xorHex(encNode, keccakHex([key, bigIntToHex32(BigInt(index))]));
}

/** Merkle proof for a ciphertext node (index in `0..2N-1`). */
export function getEncMerkleProof(tree: EncryptedBMT, index: number): EncMerkleProof {
  if (index < 0 || index >= tree.encNodes.length) {
    throw new CryptoError('LEAF_NOT_FOUND', `index ${index} outside ciphertext tree`);
  }
  const siblings: string[] = [];
  let position = index;
  for (let level = 0; level < tree.outerDepth; level += 1) {
    siblings.push(tree.levels[level][position ^ 1]);
    position >>= 1;
  }
  return { index, siblings, root: tree.encRoot };
}

/** Mirrors `FairSwapVerifier.verifyEncMerkleProof` (Phase 3) exactly. */
export function verifyEncMerkleProof(
  index: number,
  encNode: string,
  siblings: readonly string[],
  root: string,
): boolean {
  let hash = keccakHex([bigIntToHex32(BigInt(index)), encNode]);
  let position = index;
  for (const sibling of siblings) {
    hash = (position & 1) === 1 ? keccakHex([sibling, hash]) : keccakHex([hash, sibling]);
    position >>= 1;
  }
  return hash.toLowerCase() === root.toLowerCase();
}

/**
 * Step 3 — buyer-side verification. Decrypts the whole tree and localises the
 * first inconsistency into an on-chain-submittable fraud proof.
 */
export function verifyDecryptedBMT(
  encNodes: string[],
  key: string,
  expectedPlainRoot: string,
  options: VerifyBMTOptions = {},
): FairSwapVerification {
  assertKey(key);

  const { levels, encRoot, outerDepth } = buildOuterTree(encNodes);
  const tree: EncryptedBMT = {
    depth: Math.log2(encNodes.length / 2),
    leafCount: encNodes.length / 2,
    encNodes,
    encRoot,
    keyHash: keccakHex([key]),
    outerDepth,
    levels,
  };

  if (options.expectedEncRoot && encRoot.toLowerCase() !== options.expectedEncRoot.toLowerCase()) {
    throw new CryptoError(
      'ENC_ROOT_MISMATCH',
      `bundle does not match the committed encRoot (${encRoot} != ${options.expectedEncRoot})`,
    );
  }

  const nodeCount = encNodes.length;
  const leafCount = nodeCount / 2;
  const plainNodes = new Array<string>(nodeCount).fill(ZERO_HASH);
  for (let i = 1; i < nodeCount; i += 1) {
    plainNodes[i] = decryptNode(encNodes[i], key, i);
  }

  // Case 1: the root itself is a lie.
  if (plainNodes[1].toLowerCase() !== expectedPlainRoot.toLowerCase()) {
    return {
      valid: false,
      fraudType: 'ROOT',
      reason: 'decrypted root node does not equal the committed plainRoot',
      proof: {
        encRoot,
        index: 1,
        encNode: encNodes[1],
        siblings: getEncMerkleProof(tree, 1).siblings,
      },
    };
  }

  // Case 2: some internal node does not hash its children.
  for (let i = 1; i < leafCount; i += 1) {
    const expected = keccakHex([plainNodes[2 * i], plainNodes[2 * i + 1]]);
    if (plainNodes[i].toLowerCase() !== expected.toLowerCase()) {
      return {
        valid: false,
        fraudType: 'NODE',
        reason: `node ${i} does not equal keccak256(left || right)`,
        proof: {
          encRoot,
          parentIndex: i,
          parentNode: encNodes[i],
          leftNode: encNodes[2 * i],
          rightNode: encNodes[2 * i + 1],
          parentSiblings: getEncMerkleProof(tree, i).siblings,
          leftSiblings: getEncMerkleProof(tree, 2 * i).siblings,
          rightSiblings: getEncMerkleProof(tree, 2 * i + 1).siblings,
        },
      };
    }
  }

  const fileBytes = new Uint8Array(leafCount * BMT_CHUNK_SIZE);
  for (let j = 0; j < leafCount; j += 1) {
    const leaf = plainNodes[leafCount + j];
    const bytes = hexToBytesLocal(leaf);
    fileBytes.set(bytes, j * BMT_CHUNK_SIZE);
  }

  const trimmed =
    options.expectedFileLength !== undefined
      ? fileBytes.subarray(0, options.expectedFileLength)
      : fileBytes;

  return { valid: true, plainNodes, fileBytes: trimmed };
}

function hexToBytesLocal(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Convenience: build + encrypt in one call (used by the seller listing flow). */
export function encryptFile(
  fileBytes: Uint8Array,
  key: string,
  options: EncryptBMTOptions = {},
): { plaintext: PlaintextBMT; encrypted: EncryptedBMT } {
  const plaintext = buildPlaintextBMT(fileBytes);
  const encrypted = encryptBMT(plaintext.nodes, key, options);
  return { plaintext, encrypted };
}

/** Deterministic 32-byte symmetric key from arbitrary entropy (browser + Node). */
export function deriveSymmetricKey(entropy: Uint8Array): string {
  return keccak256(entropy);
}
