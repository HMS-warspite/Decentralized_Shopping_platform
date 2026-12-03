import { keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  PoseidonMerkleTree,
  buildPoseidonTree,
  computeCommitmentLeaf,
  computeZeroHashes,
  getPoseidon,
} from '../src';
import {
  POSEIDON_TREE_ZERO_SEED,
  SNARK_SCALAR_FIELD,
  TREE_DEPTH,
} from '../src/constants';

describe('Poseidon hasher (circomlib parity)', () => {
  it('matches the canonical circomlib BN254 Poseidon(1,2) constant', async () => {
    const poseidon = await getPoseidon();
    // Anchor value produced by circomlib's Poseidon — identical in circom.
    expect(poseidon([1n, 2n])).toBe(
      7853200120776062878684798364095072458815029376092732009249414926327459813530n,
    );
  });

  it('is deterministic', async () => {
    const poseidon = await getPoseidon();
    expect(poseidon([7n, 11n])).toBe(poseidon([7n, 11n]));
  });
});

describe('zero hashes (must match IncrementalPoseidonTree.sol)', () => {
  it('seeds zeros[0] from keccak256("shadowbazaar") mod p', async () => {
    const zeros = await computeZeroHashes(TREE_DEPTH);
    const expected = BigInt(keccak256(toUtf8Bytes(POSEIDON_TREE_ZERO_SEED))) % SNARK_SCALAR_FIELD;

    expect(zeros[0]).toBe(expected);
    expect(zeros).toHaveLength(TREE_DEPTH + 1);
  });

  it('chains every subsequent zero with Poseidon', async () => {
    const [zeros, poseidon] = await Promise.all([computeZeroHashes(4), getPoseidon()]);
    for (let i = 1; i < zeros.length; i += 1) {
      expect(zeros[i]).toBe(poseidon([zeros[i - 1], zeros[i - 1]]));
    }
  });

  it('exposes the empty root as zeros[depth]', async () => {
    const tree = await PoseidonMerkleTree.create(TREE_DEPTH);
    expect(tree.getRoot()).toBe(tree.zeros[TREE_DEPTH]);
    expect(tree.getRoot()).toBe(tree.zeroRoot);
    expect(tree.size).toBe(0);
  });
});

describe('PoseidonMerkleTree', () => {
  const leaves = [101n, 202n, 303n, 404n, 505n];

  it('appends leaves and advances the root', async () => {
    const tree = await PoseidonMerkleTree.create(TREE_DEPTH);
    const emptyRoot = tree.getRoot();

    leaves.forEach((leaf, index) => {
      expect(tree.insert(leaf)).toBe(index);
    });

    expect(tree.size).toBe(leaves.length);
    expect(tree.getRoot()).not.toBe(emptyRoot);
    expect(tree.getLeaf(3)).toBe(404n);
  });

  it('produces proofs that recompute the root', async () => {
    const tree = await buildPoseidonTree(leaves);

    for (let index = 0; index < leaves.length; index += 1) {
      const proof = tree.getProof(index);
      expect(proof.pathElements).toHaveLength(TREE_DEPTH);
      expect(proof.pathIndices).toHaveLength(TREE_DEPTH);
      expect(proof.root).toBe(tree.getRoot());
      await expect(tree.verifyProof(leaves[index], proof)).resolves.toBe(true);
    }
  });

  it('encodes path indices as bits of the leaf index', async () => {
    const eightLeaves = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n];
    const tree = await buildPoseidonTree(eightLeaves);

    for (const index of [0, 3, 5, 7]) {
      const proof = tree.getProof(index);
      proof.pathIndices.forEach((bit, level) => {
        expect(bit).toBe((index >> level) & 1);
        expect([0, 1]).toContain(bit);
      });
      await expect(tree.verifyProof(eightLeaves[index], proof)).resolves.toBe(true);
    }
  });

  it('fills empty siblings with the level zero hash', async () => {
    const tree = await buildPoseidonTree([1n]);
    const proof = tree.getProof(0);

    // Leaf 0 is the only occupied slot; every sibling is an empty-subtree zero.
    expect(proof.pathElements[0]).toBe(tree.zeros[0]);
    expect(proof.pathElements[TREE_DEPTH - 1]).toBe(tree.zeros[TREE_DEPTH - 1]);
  });

  it('is order sensitive', async () => {
    const a = await buildPoseidonTree([1n, 2n]);
    const b = await buildPoseidonTree([2n, 1n]);
    expect(a.getRoot()).not.toBe(b.getRoot());
  });

  it('is deterministic for the same insertion sequence', async () => {
    const a = await buildPoseidonTree(leaves);
    const b = await buildPoseidonTree(leaves);
    expect(a.getRoot()).toBe(b.getRoot());
  });

  it('rejects a proof against a different root', async () => {
    const tree = await buildPoseidonTree(leaves);
    const proof = tree.getProof(0);
    const other = await buildPoseidonTree([999n]);

    await expect(tree.verifyProof(leaves[0], { ...proof, root: other.getRoot() })).resolves.toBe(
      false,
    );
  });

  it('rejects leaves that are not field elements', async () => {
    const tree = await PoseidonMerkleTree.create(TREE_DEPTH);
    expect(() => tree.insert(SNARK_SCALAR_FIELD)).toThrow(/not a BN254 field element/);
    expect(() => tree.insert(-1n)).toThrow(/not a BN254 field element/);
  });

  it('throws when the tree is full', async () => {
    const tree = await PoseidonMerkleTree.create(2); // capacity 4
    tree.insertMany([1n, 2n, 3n, 4n]);
    expect(() => tree.insert(5n)).toThrow(/is full/);
  });

  it('throws for unknown leaf indices', async () => {
    const tree = await buildPoseidonTree([1n]);
    expect(() => tree.getProof(1)).toThrow(/no leaf inserted/);
    expect(() => tree.getLeaf(7)).toThrow(/no leaf inserted/);
  });

  it('computes the review commitment leaf', async () => {
    const [poseidon] = await Promise.all([getPoseidon()]);
    const commitment = await computeCommitmentLeaf(11n, 22n, 33n);
    expect(commitment).toBe(poseidon([11n, 22n, 33n]));
  });
});
