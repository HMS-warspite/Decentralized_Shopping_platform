import { getBytes, keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  buildPlaintextBMT,
  computeKeyHash,
  decryptNode,
  encryptBMT,
  encryptFile,
  getEncMerkleProof,
  verifyDecryptedBMT,
  verifyEncMerkleProof,
} from '../src';
import { ZERO_HASH } from '../src/constants';

const KEY = keccak256(toUtf8Bytes('shadowbazaar-fairswap-demo-key'));
const FILE = Uint8Array.from({ length: 200 }, (_, i) => (i * 7 + 3) & 0xff);

describe('plaintext BMT (1-indexed heap)', () => {
  it('pads to a power-of-two leaf count and lays out the heap correctly', () => {
    const tree = buildPlaintextBMT(FILE);

    // 200 bytes => 7 chunks => padded to 8 leaves
    expect(tree.leafCount).toBe(8);
    expect(tree.depth).toBe(3);
    expect(tree.nodes).toHaveLength(16); // indices 0..2N-1
    expect(tree.fileLength).toBe(200);
    expect(tree.nodes[0]).toBe(ZERO_HASH); // index 0 is unused padding
    expect(tree.plainRoot).toBe(tree.nodes[1]);
    expect(getBytes(tree.plainRoot)).toHaveLength(32);
  });

  it('places chunks at leaves N..2N-1 with zero padding on the last chunk', () => {
    const tree = buildPlaintextBMT(FILE);
    const leaves = tree.nodes.slice(tree.leafCount);

    expect(leaves).toHaveLength(8);
    // First leaf is the first 32 bytes of the file
    expect(leaves[0]).toBe(`0x${Buffer.from(FILE.subarray(0, 32)).toString('hex')}`);
    // 200 = 6 * 32 + 8, so leaf 6 holds 8 data bytes + 24 zero bytes
    const lastDataLeaf = getBytes(leaves[6]);
    expect(Array.from(lastDataLeaf.subarray(0, 8))).toEqual(Array.from(FILE.subarray(192, 200)));
    expect(Array.from(lastDataLeaf.subarray(8))).toEqual(new Array(24).fill(0));
    // Leaves 7 is fully padded
    expect(leaves[7]).toBe(ZERO_HASH);
  });

  it('computes internal nodes as keccak256(left || right)', () => {
    const tree = buildPlaintextBMT(FILE);
    for (let i = 1; i < tree.leafCount; i += 1) {
      const expected = keccak256(
        `0x${tree.nodes[2 * i].slice(2)}${tree.nodes[2 * i + 1].slice(2)}`,
      );
      expect(tree.nodes[i]).toBe(expected);
    }
  });

  it('is deterministic', () => {
    expect(buildPlaintextBMT(FILE).plainRoot).toBe(buildPlaintextBMT(FILE).plainRoot);
  });

  it('bumps a single-chunk file to depth 1 (on-chain bmtDepth >= 1)', () => {
    const tree = buildPlaintextBMT(new Uint8Array(32).fill(9));
    expect(tree.leafCount).toBe(2);
    expect(tree.depth).toBe(1);
  });
});

describe('ciphertext tree (Keccak256-CTR)', () => {
  it('encrypts every node as E[i] = V[i] XOR keccak256(key, i)', () => {
    const { plaintext, encrypted } = encryptFile(FILE, KEY);

    expect(encrypted.encNodes).toHaveLength(16);
    expect(encrypted.encNodes[0]).toBe(ZERO_HASH);
    expect(encrypted.depth).toBe(3);
    expect(encrypted.outerDepth).toBe(4); // ciphertext tree has 2N = 16 leaves

    for (let i = 1; i < plaintext.nodes.length; i += 1) {
      expect(decryptNode(encrypted.encNodes[i], KEY, i)).toBe(plaintext.nodes[i]);
      // Ciphertext must differ from plaintext for every node
      expect(encrypted.encNodes[i]).not.toBe(plaintext.nodes[i]);
    }
  });

  it('commits keccak256(key) as keyHash', () => {
    const { encrypted } = encryptFile(FILE, KEY);
    expect(encrypted.keyHash).toBe(computeKeyHash(KEY));
    expect(encrypted.keyHash).toBe(keccak256(KEY));
  });

  it('binds the leaf index into the ciphertext leaf hash', () => {
    const { encrypted } = encryptFile(FILE, KEY);
    // levels[0] must be keccak256(abi.encodePacked(uint256(index), encNode))
    for (const index of [0, 1, 7, 15]) {
      const expected = keccak256(
        `0x${index.toString(16).padStart(64, '0')}${encrypted.encNodes[index].slice(2)}`,
      );
      expect(encrypted.levels[0][index]).toBe(expected);
    }
  });

  it('produces different ciphertexts for different keys', () => {
    const otherKey = keccak256(toUtf8Bytes('another-key'));
    const a = encryptFile(FILE, KEY);
    const b = encryptFile(FILE, otherKey);
    expect(a.encrypted.encRoot).not.toBe(b.encrypted.encRoot);
  });

  it('emits valid Merkle proofs for every ciphertext node', () => {
    const { encrypted } = encryptFile(FILE, KEY);

    for (let index = 0; index < encrypted.encNodes.length; index += 1) {
      const proof = getEncMerkleProof(encrypted, index);
      expect(proof.siblings).toHaveLength(encrypted.outerDepth);
      expect(
        verifyEncMerkleProof(index, encrypted.encNodes[index], proof.siblings, encrypted.encRoot),
      ).toBe(true);
    }
  });
});

describe('honest delivery', () => {
  it('reconstructs the exact original file', () => {
    const { plaintext, encrypted } = encryptFile(FILE, KEY);

    const result = verifyDecryptedBMT(encrypted.encNodes, KEY, plaintext.plainRoot, {
      expectedEncRoot: encrypted.encRoot,
      expectedFileLength: FILE.length,
    });

    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error('unreachable');
    expect(Array.from(result.fileBytes)).toEqual(Array.from(FILE));
  });

  it('returns the full padded payload when no length is supplied', () => {
    const { plaintext, encrypted } = encryptFile(FILE, KEY);
    const result = verifyDecryptedBMT(encrypted.encNodes, KEY, plaintext.plainRoot);

    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error('unreachable');
    expect(result.fileBytes).toHaveLength(8 * 32);
  });

  it('rejects a bundle that does not match the committed encRoot', () => {
    const { plaintext, encrypted } = encryptFile(FILE, KEY);
    const otherKey = keccak256(toUtf8Bytes('attacker-key'));
    const other = encryptFile(FILE, otherKey);

    expect(() =>
      verifyDecryptedBMT(encrypted.encNodes, KEY, plaintext.plainRoot, {
        expectedEncRoot: other.encrypted.encRoot,
      }),
    ).toThrow(/does not match the committed encRoot/);
  });
});

describe('FairSwap fraud proofs', () => {
  it('Case 1: detects a forged root node and produces an on-chain-verifiable proof', () => {
    const honest = encryptFile(FILE, KEY);
    // Seller corrupts node 1 (the root) without fixing its ancestors.
    const malicious = encryptBMT(honest.plaintext.nodes, KEY, { tamperIndex: 1 });

    const result = verifyDecryptedBMT(malicious.encNodes, KEY, honest.plaintext.plainRoot);
    if (result.valid || result.fraudType !== 'ROOT') throw new Error('expected ROOT fraud');

    const proof = result.proof;
    expect(proof.index).toBe(1);
    expect(proof.encNode).toBe(malicious.encNodes[1]);
    expect(proof.encRoot).toBe(malicious.encRoot);

    // The proof must be acceptable by FairSwapVerifier.verifyRootFraud
    expect(verifyEncMerkleProof(proof.index, proof.encNode, proof.siblings, proof.encRoot)).toBe(
      true,
    );

    // And decryption of the submitted node must indeed disagree with plainRoot
    expect(decryptNode(proof.encNode, KEY, 1)).not.toBe(honest.plaintext.plainRoot);
  });

  it('Case 2: detects a corrupted internal node and proves it with three Merkle paths', () => {
    const honest = encryptFile(FILE, KEY);
    // Node 5 is internal for a depth-3 tree (leaves start at index 8).
    const malicious = encryptBMT(honest.plaintext.nodes, KEY, { tamperIndex: 5 });

    const result = verifyDecryptedBMT(malicious.encNodes, KEY, honest.plaintext.plainRoot);
    if (result.valid || result.fraudType !== 'NODE') throw new Error('expected NODE fraud');

    const proof = result.proof;
    // The root ciphertext is untouched, so the break surfaces at node 5's parent.
    expect(proof.parentIndex).toBe(2);
    expect(proof.parentNode).toBe(malicious.encNodes[2]);
    expect(proof.leftNode).toBe(malicious.encNodes[4]);
    expect(proof.rightNode).toBe(malicious.encNodes[5]);

    // All three paths must belong to the committed ciphertext root
    expect(
      verifyEncMerkleProof(proof.parentIndex, proof.parentNode, proof.parentSiblings, proof.encRoot),
    ).toBe(true);
    expect(
      verifyEncMerkleProof(
        proof.parentIndex * 2,
        proof.leftNode,
        proof.leftSiblings,
        proof.encRoot,
      ),
    ).toBe(true);
    expect(
      verifyEncMerkleProof(
        proof.parentIndex * 2 + 1,
        proof.rightNode,
        proof.rightSiblings,
        proof.encRoot,
      ),
    ).toBe(true);

    // The on-chain check: decrypted parent != keccak256(decrypted left || decrypted right)
    const parent = decryptNode(proof.parentNode, KEY, proof.parentIndex);
    const left = decryptNode(proof.leftNode, KEY, proof.parentIndex * 2);
    const right = decryptNode(proof.rightNode, KEY, proof.parentIndex * 2 + 1);
    expect(parent).not.toBe(keccak256(`0x${left.slice(2)}${right.slice(2)}`));
  });

  it('reports the first inconsistent triple in heap order (root child case)', () => {
    const honest = encryptFile(FILE, KEY);
    // Corrupting node 3 (a direct child of the root) breaks the root's own
    // children hash — the root ciphertext itself stays honest, so this is still
    // a NODE fraud rather than a ROOT fraud.
    const malicious = encryptBMT(honest.plaintext.nodes, KEY, { tamperIndex: 3 });

    const result = verifyDecryptedBMT(malicious.encNodes, KEY, honest.plaintext.plainRoot);
    if (result.valid || result.fraudType !== 'NODE') throw new Error('expected NODE fraud');

    expect(result.proof.parentIndex).toBe(1);
    expect(result.proof.leftNode).toBe(malicious.encNodes[2]);
    expect(result.proof.rightNode).toBe(malicious.encNodes[3]);
    expect(
      verifyEncMerkleProof(
        result.proof.parentIndex,
        result.proof.parentNode,
        result.proof.parentSiblings,
        result.proof.encRoot,
      ),
    ).toBe(true);
  });

  it('rejects a forged fraud proof for an honest delivery', () => {
    const { plaintext, encrypted } = encryptFile(FILE, KEY);

    // Buyer lies: swaps in a node that is not part of the tree.
    const fakeNode = keccak256(toUtf8Bytes('not-a-real-node'));
    const proof = getEncMerkleProof(encrypted, 3);

    expect(verifyEncMerkleProof(3, fakeNode, proof.siblings, encrypted.encRoot)).toBe(false);
    // Honest delivery still verifies
    expect(verifyDecryptedBMT(encrypted.encNodes, KEY, plaintext.plainRoot).valid).toBe(true);
  });

  it('rejects a fraud proof whose sibling path was tampered with', () => {
    const honest = encryptFile(FILE, KEY);
    const malicious = encryptBMT(honest.plaintext.nodes, KEY, { tamperIndex: 1 });
    const result = verifyDecryptedBMT(malicious.encNodes, KEY, honest.plaintext.plainRoot);
    if (result.valid || result.fraudType !== 'ROOT') throw new Error('expected ROOT fraud');

    const tamperedSiblings = [...result.proof.siblings];
    tamperedSiblings[0] = keccak256(toUtf8Bytes('swapped'));

    expect(
      verifyEncMerkleProof(1, result.proof.encNode, tamperedSiblings, result.proof.encRoot),
    ).toBe(false);
  });

  it('cannot be fooled by decrypting with the wrong key', () => {
    const { plaintext, encrypted } = encryptFile(FILE, KEY);
    const wrongKey = keccak256(toUtf8Bytes('wrong-key'));

    const result = verifyDecryptedBMT(encrypted.encNodes, wrongKey, plaintext.plainRoot);
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error('unreachable');
    expect(result.fraudType).toBe('ROOT');
  });
});
