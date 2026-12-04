// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title FairSwapVerifier
 * @notice O(log N) mathematical fraud proofs for encrypted binary Merkle trees.
 *
 * This library is the on-chain twin of `packages/shared-crypto/src/fairswap.ts`.
 * Every convention below is mirrored there byte-for-byte; changing one side
 * without the other silently turns honest deliveries into "fraud".
 *
 * Encoding contract
 * -----------------
 *   plaintext tree   : 1-indexed heap, root at 1, children 2i / 2i+1,
 *                      leaves at N..2N-1 where N = 2^bmtDepth
 *   node encryption  : E[i] = V[i] XOR keccak256(abi.encodePacked(key, uint256(i)))
 *   ciphertext tree  : leaves are E[0..2N-1] with E[0] = bytes32(0), and the
 *                      leaf hash binds the index:
 *                          leafHash(i) = keccak256(abi.encodePacked(uint256(i), E[i]))
 *   ciphertext height: bmtDepth + 1  (2N leaves)
 *
 * Why the leaf hash includes the index
 * ------------------------------------
 * Without it, two identical ciphertext nodes could be swapped between positions
 * and still produce a valid path, letting a malicious seller relocate a broken
 * node out of the proof. Binding the index makes every leaf position unique.
 *
 * Why the bounds checks are mandatory
 * -----------------------------------
 * `siblings.length == bmtDepth + 1` and `1 <= parentIndex < 2^bmtDepth` are not
 * cosmetic. A truncated path would let an attacker "prove" a node at the wrong
 * level (the recomputed root would still match because the loop just runs
 * fewer rounds), and an out-of-range parent index would read children that do
 * not exist in the heap. Either bug converts this library from "convicts liars"
 * into "convicts honest sellers", which is strictly worse than no fraud proof.
 */
library FairSwapVerifier {
    /// @dev Accepted plaintext tree depth range (N = 2^depth leaves).
    uint256 internal constant MIN_BMT_DEPTH = 1;
    uint256 internal constant MAX_BMT_DEPTH = 16;

    /// @dev Root node index in the 1-indexed heap.
    uint256 internal constant ROOT_INDEX = 1;

    error InvalidBmtDepth();
    error InvalidMerkleProofLength();
    error InvalidRootIndex();
    error InvalidParentIndex();
    error InvalidMerkleProof();
    error InvalidEncRoot();

    /**
     * @notice Ciphertext leaf hash, binding the position to the node.
     */
    function hashEncLeaf(uint256 index, bytes32 encNode) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(index, encNode));
    }

    /**
     * @notice Recompute the ciphertext Merkle root for a node position.
     * @param index Leaf index in [0, 2N-1].
     * @param encNode Ciphertext node at that index.
     * @param siblings Sibling hashes, leaf level first (length must be depth+1).
     * @param encRoot Committed ciphertext root.
     * @param bmtDepth Plaintext tree depth.
     */
    function verifyEncMerkleProof(
        uint256 index,
        bytes32 encNode,
        bytes32[] calldata siblings,
        bytes32 encRoot,
        uint8 bmtDepth
    ) internal pure returns (bool) {
        if (bmtDepth < MIN_BMT_DEPTH || bmtDepth > MAX_BMT_DEPTH) revert InvalidBmtDepth();
        if (siblings.length != uint256(bmtDepth) + 1) revert InvalidMerkleProofLength();
        if (index >= (uint256(1) << (uint256(bmtDepth) + 1))) revert InvalidParentIndex();

        bytes32 hash = hashEncLeaf(index, encNode);
        uint256 position = index;

        for (uint256 i = 0; i < siblings.length; i++) {
            if ((position & 1) == 1) {
                hash = keccak256(abi.encodePacked(siblings[i], hash));
            } else {
                hash = keccak256(abi.encodePacked(hash, siblings[i]));
            }
            position >>= 1;
        }

        return hash == encRoot;
    }

    /**
     * @notice Decrypt one ciphertext node: V[i] = E[i] XOR keccak256(key, i).
     */
    function decryptNode(bytes32 encNode, bytes32 key, uint256 index) internal pure returns (bytes32) {
        return bytes32(uint256(encNode) ^ uint256(keccak256(abi.encodePacked(key, index))));
    }

    /**
     * @notice Case 1 — the decrypted root does not equal the committed plainRoot.
     * @dev The buyer submits E[1] plus its path; the library proves E[1] really
     *      sits at index 1 of encRoot, then shows that decrypting it disagrees
     *      with plainRoot. One hash proves the whole tree is a lie.
     * @return proven True when the seller is mathematically convicted.
     */
    function verifyRootFraud(
        bytes32 key,
        bytes32 plainRoot,
        bytes32 encRoot,
        bytes32 encNode,
        bytes32[] calldata siblings,
        uint8 bmtDepth
    ) internal pure returns (bool proven) {
        if (bmtDepth < MIN_BMT_DEPTH || bmtDepth > MAX_BMT_DEPTH) revert InvalidBmtDepth();
        if (siblings.length != uint256(bmtDepth) + 1) revert InvalidMerkleProofLength();
        if (encRoot == bytes32(0)) revert InvalidEncRoot();

        // E[1] must genuinely belong to the committed ciphertext root.
        if (!verifyEncMerkleProof(ROOT_INDEX, encNode, siblings, encRoot, bmtDepth)) {
            revert InvalidMerkleProof();
        }

        return decryptNode(encNode, key, ROOT_INDEX) != plainRoot;
    }

    /**
     * @notice Case 2 — a decrypted internal node does not hash its children.
     * @dev Requires three independent Merkle paths (parent, left, right) so the
     *      buyer cannot fabricate a node triple that is not part of encRoot.
     * @return proven True when the seller is mathematically convicted.
     */
    function verifyNodeFraud(
        bytes32 key,
        bytes32 encRoot,
        uint256 parentIndex,
        bytes32 parentNode,
        bytes32 leftNode,
        bytes32 rightNode,
        bytes32[] calldata parentSiblings,
        bytes32[] calldata leftSiblings,
        bytes32[] calldata rightSiblings,
        uint8 bmtDepth
    ) internal pure returns (bool proven) {
        if (bmtDepth < MIN_BMT_DEPTH || bmtDepth > MAX_BMT_DEPTH) revert InvalidBmtDepth();
        if (encRoot == bytes32(0)) revert InvalidEncRoot();

        // The parent must be a real internal node: 1 <= parentIndex < 2^depth.
        // index 0 is padding and indices >= 2^depth are leaves.
        if (parentIndex < ROOT_INDEX || parentIndex >= (uint256(1) << bmtDepth)) {
            revert InvalidParentIndex();
        }

        uint256 leftIndex = parentIndex * 2;
        uint256 rightIndex = leftIndex + 1;

        if (!verifyEncMerkleProof(parentIndex, parentNode, parentSiblings, encRoot, bmtDepth)) {
            revert InvalidMerkleProof();
        }
        if (!verifyEncMerkleProof(leftIndex, leftNode, leftSiblings, encRoot, bmtDepth)) {
            revert InvalidMerkleProof();
        }
        if (!verifyEncMerkleProof(rightIndex, rightNode, rightSiblings, encRoot, bmtDepth)) {
            revert InvalidMerkleProof();
        }

        bytes32 parent = decryptNode(parentNode, key, parentIndex);
        bytes32 left = decryptNode(leftNode, key, leftIndex);
        bytes32 right = decryptNode(rightNode, key, rightIndex);

        return parent != keccak256(abi.encodePacked(left, right));
    }
}
