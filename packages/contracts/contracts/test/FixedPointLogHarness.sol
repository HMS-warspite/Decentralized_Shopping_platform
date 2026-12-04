// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FixedPointLog} from "../libraries/FixedPointLog.sol";

/**
 * @title FixedPointLogHarness
 * @notice Test-only wrapper that exposes the internal library functions.
 *
 * `FixedPointLog` uses `internal` functions so they get inlined into every
 * consumer; that makes them unreachable from a test's ABI. This harness exists
 * purely so the collateral curve can be asserted directly against the values in
 * whitepaper section 3.2.1 (R=0 -> 100%, R=50 -> 41.02%, R>=207 -> 20%).
 *
 * It holds no state and is never deployed by `scripts/deploy.ts`.
 */
contract FixedPointLogHarness {
    function lnWad(uint256 x) external pure returns (uint256) {
        return FixedPointLog.lnWad(x);
    }

    function calcCollateralBps(uint256 reputation) external pure returns (uint256) {
        return FixedPointLog.calcCollateralBps(reputation);
    }

    function calcCollateral(uint256 price, uint256 reputation) external pure returns (uint256) {
        return FixedPointLog.calcCollateral(price, reputation);
    }
}
