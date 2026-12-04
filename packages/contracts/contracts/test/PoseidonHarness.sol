// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "poseidon-solidity/PoseidonT3.sol";
import {IncrementalPoseidonTree} from "../IncrementalPoseidonTree.sol";
import {FairSwapVerifier} from "../FairSwapVerifier.sol";

/**
 * @title PoseidonHarness
 * @notice Test-only bridge that exposes the on-chain Poseidon primitive and the
 *         tree's zero-hash ladder to the cross-language parity suite.
 *
 * Without this, `PoseidonT3.hash` (a library function) and the `zeros` array
 * (a public getter on a deployed tree) would each need their own plumbing in
 * the tests. This harness pins them behind one ABI.
 *
 * Deploy it with the PoseidonT3 library linked:
 *   getContractFactory('PoseidonHarness', { libraries: { PoseidonT3: addr } })
 */
contract PoseidonHarness {
    IncrementalPoseidonTree public immutable tree;

    constructor(address tree_) {
        tree = IncrementalPoseidonTree(tree_);
    }

    /// @notice Poseidon(left, right) using the circomlib-compatible T3 gadget.
    function poseidon(uint256 left, uint256 right) external pure returns (uint256) {
        return PoseidonT3.hash([left, right]);
    }

    /// @notice Zero hash at a given level (0..16).
    function zeros(uint256 level) external view returns (uint256) {
        return tree.zeros(level);
    }

    /// @notice Empty-tree root, i.e. zeros[16].
    function zeroRoot() external view returns (uint256) {
        return tree.getZeroRoot();
    }

    /// @notice Ciphertext Merkle proof verification, exposed for parity checks.
    function verifyEncMerkleProof(
        uint256 index,
        bytes32 encNode,
        bytes32[] calldata siblings,
        bytes32 encRoot,
        uint8 bmtDepth
    ) external pure returns (bool) {
        return FairSwapVerifier.verifyEncMerkleProof(index, encNode, siblings, encRoot, bmtDepth);
    }

    /// @notice Node decryption, exposed so parity tests can compare bytes.
    function decryptNode(bytes32 encNode, bytes32 key, uint256 index) external pure returns (bytes32) {
        return FairSwapVerifier.decryptNode(encNode, key, index);
    }
}
