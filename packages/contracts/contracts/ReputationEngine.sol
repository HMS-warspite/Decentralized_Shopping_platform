// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FixedPointLog} from "./libraries/FixedPointLog.sol";

/**
 * @title ReputationEngine
 * @notice On-chain seller reputation R and the collateral ratio derived from it.
 *
 * Rating deltas (whitepaper section 3.2.2):
 *   5 stars -> R += 15
 *   4 stars -> R +=  8
 *   3 stars -> R +=  0
 *   2 stars -> R -= 15  (floored at 0)
 *   1 star  -> R -= 30  (floored at 0)
 *
 * A FairSwap fraud conviction or a mutual-assured-destruction event calls
 * `slashSeller`, which resets R to 0 and increments `slashedCount`. Resetting
 * to 0 (rather than decrementing) is deliberate: a proven fraud wipes the
 * seller's entire accumulated credit history, which is the harshest
 * non-monetary punishment available and instantly pushes their collateral
 * requirement back to 100%.
 *
 * Only the core contract may mutate state; `core` is immutable and set in the
 * constructor, so there is no admin path to inflate a reputation score.
 */
contract ReputationEngine {
    using FixedPointLog for uint256;

    error NotCore();
    error InvalidRating();

    /// @notice Reputation score R. Unbounded upward, floored at 0.
    mapping(address => uint256) public reputationScore;

    /// @notice Number of accepted reviews per seller.
    mapping(address => uint256) public reviewCount;

    /// @notice Number of times a seller was slashed to zero.
    mapping(address => uint256) public slashedCount;

    /// @notice Only writer of reputation state.
    address public immutable core;

    event ReputationUpdated(
        address indexed seller,
        uint256 previousScore,
        uint256 newScore,
        uint8 rating
    );
    event SellerSlashed(address indexed seller, uint256 previousScore, uint256 slashCount);

    constructor(address core_) {
        core = core_;
    }

    modifier onlyCore() {
        if (msg.sender != core) revert NotCore();
        _;
    }

    /**
     * @notice Apply a 1..5 star review to a seller.
     * @dev The rating has already been proven inside the Groth16 circuit, so it
     *      is trustworthy by the time it reaches this function.
     */
    function applyRating(address seller, uint8 rating) external onlyCore returns (uint256 newScore) {
        if (rating < 1 || rating > 5) revert InvalidRating();

        uint256 previous = reputationScore[seller];
        uint256 updated = previous;

        if (rating == 5) {
            updated = previous + 15;
        } else if (rating == 4) {
            updated = previous + 8;
        } else if (rating == 3) {
            updated = previous;
        } else if (rating == 2) {
            updated = previous > 15 ? previous - 15 : 0;
        } else {
            // rating == 1
            updated = previous > 30 ? previous - 30 : 0;
        }

        reputationScore[seller] = updated;
        reviewCount[seller] += 1;

        emit ReputationUpdated(seller, previous, updated, rating);
        return updated;
    }

    /**
     * @notice Wipe a seller's reputation after a proven fraud.
     * @dev Also used by the physical track's mutual-assured-destruction path.
     */
    function slashSeller(address seller) external onlyCore {
        uint256 previous = reputationScore[seller];
        reputationScore[seller] = 0;
        slashedCount[seller] += 1;

        emit SellerSlashed(seller, previous, slashedCount[seller]);
    }

    /// @notice Current collateral ratio in bps for a seller.
    function collateralBps(address seller) external view returns (uint256) {
        return FixedPointLog.calcCollateralBps(reputationScore[seller]);
    }

    /// @notice Required collateral for `price` at the seller's current R.
    function collateralFor(address seller, uint256 price) external view returns (uint256) {
        return FixedPointLog.calcCollateral(price, reputationScore[seller]);
    }
}
