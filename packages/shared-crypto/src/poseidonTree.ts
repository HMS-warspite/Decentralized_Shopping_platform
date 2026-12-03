import { buildPoseidon } from 'circomlibjs';
import { keccak256, toUtf8Bytes } from 'ethers';
import { POSEIDON_TREE_ZERO_SEED, SNARK_SCALAR_FIELD, TREE_DEPTH } from './constants';
import { CryptoError } from './errors';
import { assertFieldElement } from './utils';

/**
 * Off-chain mirror of `IncrementalPoseidonTree.sol` (Depth 16, 30-root history).
 *
 * Zero values MUST match the contract byte-for-byte (AGENTS.md §4.1):
 *   zeros[0] = keccak256(utf8("shadowbazaar")) % SNARK_SCALAR_FIELD
 *   zeros[i] = Poseidon(zeros[i-1], zeros[i-1])
 */

export type PoseidonFn = (inputs: readonly bigint[]) => bigint;

let poseidonPromise: Promise<PoseidonFn> | null = null;

/** Lazily initialise `circomlibjs`'s BN254 Poseidon (matches circomlib constants). */
export function getPoseidon(): Promise<PoseidonFn> {
  if (!poseidonPromise) {
    poseidonPromise = buildPoseidon().then((poseidon) => (inputs: readonly bigint[]) =>
      BigInt(poseidon.F.toString(poseidon([...inputs]))),
    );
  }
  return poseidonPromise;
}

export interface MerkleProof {
  /** Sibling at each level, leaf level first. */
  pathElements: bigint[];
  /** 0 = current node is the left child, 1 = right child. */
  pathIndices: number[];
  root: bigint;
}

/** Compute the `depth + 1` zero hashes used for empty subtrees. */
export async function computeZeroHashes(depth: number = TREE_DEPTH): Promise<bigint[]> {
  const poseidon = await getPoseidon();
  const zeros = new Array<bigint>(depth + 1);
  zeros[0] = BigInt(keccak256(toUtf8Bytes(POSEIDON_TREE_ZERO_SEED))) % SNARK_SCALAR_FIELD;
  for (let i = 1; i <= depth; i += 1) {
    zeros[i] = poseidon([zeros[i - 1], zeros[i - 1]]);
  }
  return zeros;
}

export class PoseidonMerkleTree {
  private readonly levels: Array<Array<bigint | undefined>>;
  private nextIndex = 0;

  private constructor(
    public readonly depth: number,
    public readonly zeros: bigint[],
    private readonly poseidon: PoseidonFn,
  ) {
    this.levels = Array.from({ length: depth + 1 }, () => []);
  }

  static async create(depth: number = TREE_DEPTH): Promise<PoseidonMerkleTree> {
    if (depth < 1 || depth > 32) {
      throw new CryptoError('INVALID_ARGUMENT', `unsupported tree depth ${depth}`);
    }
    const [poseidon, zeros] = await Promise.all([getPoseidon(), computeZeroHashes(depth)]);
    return new PoseidonMerkleTree(depth, zeros, poseidon);
  }

  /** Root of the empty tree (== `zeros[depth]`). */
  get zeroRoot(): bigint {
    return this.zeros[this.depth];
  }

  get size(): number {
    return this.nextIndex;
  }

  get capacity(): number {
    return 2 ** this.depth;
  }

  /** Append a commitment leaf; returns its index. */
  insert(leaf: bigint): number {
    assertFieldElement(leaf, 'leaf');
    if (this.nextIndex >= this.capacity) {
      throw new CryptoError('TREE_FULL', `tree of depth ${this.depth} is full`);
    }

    const index = this.nextIndex;
    this.levels[0][index] = leaf;

    for (let level = 0; level < this.depth; level += 1) {
      const position = index >> (level + 1);
      const left = this.levels[level][2 * position] ?? this.zeros[level];
      const right = this.levels[level][2 * position + 1] ?? this.zeros[level];
      this.levels[level + 1][position] = this.poseidon([left, right]);
    }

    this.nextIndex += 1;
    return index;
  }

  insertMany(leaves: readonly bigint[]): number[] {
    return leaves.map((leaf) => this.insert(leaf));
  }

  getRoot(): bigint {
    return this.levels[this.depth][0] ?? this.zeros[this.depth];
  }

  getLeaf(index: number): bigint {
    const leaf = this.levels[0][index];
    if (leaf === undefined) {
      throw new CryptoError('LEAF_NOT_FOUND', `no leaf inserted at index ${index}`);
    }
    return leaf;
  }

  getProof(index: number): MerkleProof {
    if (index < 0 || index >= this.nextIndex) {
      throw new CryptoError('LEAF_NOT_FOUND', `no leaf inserted at index ${index}`);
    }

    const pathElements: bigint[] = [];
    const pathIndices: number[] = [];

    for (let level = 0; level < this.depth; level += 1) {
      const position = index >> level;
      pathElements.push(this.levels[level][position ^ 1] ?? this.zeros[level]);
      pathIndices.push(position & 1);
    }

    return { pathElements, pathIndices, root: this.getRoot() };
  }

  /** Recompute the root from a leaf + proof (mirrors the circom circuit). */
  async verifyProof(leaf: bigint, proof: MerkleProof): Promise<boolean> {
    let current = leaf;
    for (let level = 0; level < this.depth; level += 1) {
      const sibling = proof.pathElements[level];
      const isRight = proof.pathIndices[level] === 1;
      current = isRight
        ? this.poseidon([sibling, current])
        : this.poseidon([current, sibling]);
    }
    return current === proof.root;
  }
}

/** Convenience: build a tree from an ordered list of commitments. */
export async function buildPoseidonTree(
  leaves: readonly bigint[],
  depth: number = TREE_DEPTH,
): Promise<PoseidonMerkleTree> {
  const tree = await PoseidonMerkleTree.create(depth);
  tree.insertMany(leaves);
  return tree;
}

/** Poseidon(secret, nullifier, productId) — the review eligibility commitment. */
export async function computeCommitmentLeaf(
  secret: bigint,
  nullifier: bigint,
  productId: bigint,
): Promise<bigint> {
  const poseidon = await getPoseidon();
  return poseidon([secret, nullifier, productId]);
}
