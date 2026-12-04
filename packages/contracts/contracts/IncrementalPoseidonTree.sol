// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// poseidon-solidity exposes PoseidonT3 as a library with a PUBLIC function, so
// it is deployed once and linked into this contract's bytecode. Its constants
// are the circomlib BN254 round constants, which is what makes the on-chain
// hash bit-identical to `circomlibjs.buildPoseidon()` off-chain.
import "poseidon-solidity/PoseidonT3.sol";

/**
 * @title IncrementalPoseidonTree
 * @notice Append-only depth-16 Poseidon Merkle tree of review commitments,
 *         with a 30-slot ring buffer of historical roots.
 *
 * Why a ring buffer
 * -----------------
 * A buyer generates a Groth16 proof against the root they read from the chain.
 * If another order completes in the same block, the root changes and a naive
 * "current root only" check would invalidate the in-flight proof. Keeping the
 * last 30 roots means concurrent completions never break a valid proof.
 *
 * Why the zero values are custom
 * ------------------------------
 *   zeros[0] = keccak256("shadowbazaar") % SNARK_SCALAR_FIELD
 *   zeros[i] = Poseidon(zeros[i-1], zeros[i-1])
 *
 * The off-chain `PoseidonMerkleTree` uses the exact same seed, so a tree built
 * in the browser and the tree built here produce identical roots. Hardcoding
 * Tornado's zeros instead would silently diverge and every proof would fail.
 */
contract IncrementalPoseidonTree {
    /// @notice Tree depth: 2^16 = 65,536 review commitments.
    uint256 public constant DEPTH = 16;

    /// @notice Number of historical roots retained.
    uint256 public constant ROOT_HISTORY_SIZE = 30;

    /// @notice BN254 scalar field modulus.
    uint256 public constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    error NotDeployer();
    error ZeroAddress();
    error AlreadyWired();
    error NotCore();
    error TreeFull();
    error LeafNotInField();

    /// @notice Deployer allowed to wire the core contract exactly once.
    address public immutable deployer;

    /// @notice Only this address may insert leaves (ShadowBazaarCore).
    address public core;

    /// @notice Index that the next inserted leaf will occupy.
    uint256 public nextIndex;

    /// @dev Cached left-subtree hashes, one per level (Tornado-style append).
    uint256[DEPTH] public filledSubtrees;

    /// @notice Zero hash per level; `zeros[DEPTH]` is the empty-tree root.
    uint256[DEPTH + 1] public zeros;

    /// @notice Ring buffer of the last ROOT_HISTORY_SIZE roots.
    uint256[ROOT_HISTORY_SIZE] public roots;

    /// @notice Slot of the most recently written root.
    uint256 public currentRootIndex;

    event LeafInserted(uint256 indexed leafIndex, uint256 leaf, uint256 root);
    event CoreWired(address indexed core);

    constructor() {
        deployer = msg.sender;

        zeros[0] = uint256(keccak256("shadowbazaar")) % SNARK_SCALAR_FIELD;
        for (uint256 i = 1; i <= DEPTH; i++) {
            zeros[i] = PoseidonT3.hash([zeros[i - 1], zeros[i - 1]]);
        }

        // Seed the ring buffer with the empty root so an immediate
        // `isKnownRoot(emptyRoot)` check succeeds.
        roots[0] = zeros[DEPTH];
    }

    /**
     * @notice Wire the core contract that is allowed to insert leaves.
     * @dev Callable once, by the deployer only, and it grants no ability to
     *      move funds — it only unlocks `insert`. Called from the deploy script
     *      right after the core is deployed.
     */
    function setCore(address core_) external {
        if (msg.sender != deployer) revert NotDeployer();
        // A zero address would permanently brick the tree: `insert` could never
        // be called again and the wiring can only happen once.
        if (core_ == address(0)) revert ZeroAddress();
        if (core != address(0)) revert AlreadyWired();
        core = core_;
        emit CoreWired(core_);
    }

    /// @notice Poseidon(left, right) using the circomlib-compatible T3 gadget.
    function hashLeftRight(uint256 left, uint256 right) public pure returns (uint256) {
        return PoseidonT3.hash([left, right]);
    }

    /**
     * @notice Append a commitment leaf.
     * @param leaf Field element (Poseidon(secret, nullifier, productId)).
     * @return index Position of the inserted leaf.
     */
    function insert(uint256 leaf) external returns (uint256 index) {
        if (msg.sender != core) revert NotCore();
        if (leaf >= SNARK_SCALAR_FIELD) revert LeafNotInField();

        uint256 currentIndex = nextIndex;
        if (currentIndex >= (1 << DEPTH)) revert TreeFull();

        uint256 currentLevelHash = leaf;
        uint256 left;
        uint256 right;

        for (uint256 i = 0; i < DEPTH; i++) {
            if (currentIndex % 2 == 0) {
                // This node is a left child: it becomes the cached subtree root.
                left = currentLevelHash;
                right = zeros[i];
                filledSubtrees[i] = currentLevelHash;
            } else {
                left = filledSubtrees[i];
                right = currentLevelHash;
            }
            currentLevelHash = PoseidonT3.hash([left, right]);
            currentIndex /= 2;
        }

        index = nextIndex;
        nextIndex = index + 1;

        uint256 newRoot = currentLevelHash;
        currentRootIndex = (currentRootIndex + 1) % ROOT_HISTORY_SIZE;
        roots[currentRootIndex] = newRoot;

        emit LeafInserted(index, leaf, newRoot);
    }

    /// @notice Most recently produced root.
    function getLastRoot() public view returns (uint256) {
        return roots[currentRootIndex];
    }

    /// @notice Empty-tree root (`zeros[DEPTH]`).
    function getZeroRoot() external view returns (uint256) {
        return zeros[DEPTH];
    }

    /**
     * @notice Whether `root` is one of the last ROOT_HISTORY_SIZE roots.
     * @dev A zero root is never valid, so a proof cannot target an unwritten
     *      slot in the ring buffer.
     */
    function isKnownRoot(uint256 root) public view returns (bool) {
        if (root == 0) return false;

        uint256 idx = currentRootIndex;
        for (uint256 i = 0; i < ROOT_HISTORY_SIZE; i++) {
            if (roots[idx] == root) return true;
            if (idx == 0) {
                idx = ROOT_HISTORY_SIZE - 1;
            } else {
                unchecked {
                    --idx;
                }
            }
        }
        return false;
    }
}
