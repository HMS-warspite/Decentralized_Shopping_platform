// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IPoseidonTree
 * @notice Minimal surface of `IncrementalPoseidonTree` that the marketplace
 *         actually consumes.
 *
 * @dev Why this interface exists (build correctness, not style):
 *
 *      `IncrementalPoseidonTree` links against the external `PoseidonT3`
 *      library. Importing the CONCRETE tree from `ShadowBazaarCore` pulls
 *      `PoseidonT3.sol` into the core's compilation unit, which is built with
 *      the default settings (Yul optimiser OFF for build speed). In that
 *      pipeline the Poseidon library balloons to ~29 KB — above the 24,576-byte
 *      EIP-170 limit — and Hardhat then has TWO competing artifacts for the same
 *      source name, so whichever job finishes last wins. Depending on timing the
 *      deploy script could pick up the undeployable 29 KB build.
 *
 *      Depending on this interface instead keeps `PoseidonT3` confined to the
 *      job that carries its own compiler override, so exactly one artifact
 *      exists and it is always the deployable 16 KB one.
 */
interface IPoseidonTree {
    /**
     * @notice Append a review commitment leaf.
     * @param leaf Field element (Poseidon(secret, nullifier, productId)).
     * @return index Position the leaf was inserted at.
     */
    function insert(uint256 leaf) external returns (uint256 index);

    /**
     * @notice Whether `root` appears in the 30-slot root history buffer.
     * @param root Candidate root submitted alongside a ZK proof.
     * @return True when the root was produced by this tree within the window.
     */
    function isKnownRoot(uint256 root) external view returns (bool);

    /// @notice Most recently produced root.
    function getLastRoot() external view returns (uint256);
}
