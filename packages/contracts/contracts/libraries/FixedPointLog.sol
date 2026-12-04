// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title FixedPointLog
 * @notice WAD (1e18) fixed-point natural logarithm and the reputation-weighted
 *         dynamic collateral curve from whitepaper section 3.2.
 *
 * Model
 * -----
 *   rate(R) = max(alpha_min, 1 - beta * ln(1 + R))
 *   d_S(R)  = P * rate(R)
 *
 *   alpha_max = 100% (10_000 bps)  new seller, R = 0
 *   alpha_min =  20% ( 2_000 bps)  hard floor
 *   beta      = 0.15 (0.15e18 WAD)
 *
 * The floor is not cosmetic: it guarantees that even a seller with an enormous
 * reputation always has skin in the game, so the incentive constraint
 * `d_S(R) + delta_V_future(R) > P` keeps holding as R grows.
 *
 * Algorithm
 * ---------
 * Solidity has no floating point, so `ln` is computed with a range reduction
 * plus an atanh series:
 *
 *   x = m * 2^k          with m in [1, 2)   (binary shifts, exact)
 *   ln(x) = k*ln(2) + ln(m)
 *   ln(m) = 2 * (y + y^3/3 + y^5/5 + y^7/7 + y^9/9),  y = (m-1)/(m+1)
 *
 * The domain is x >= 1 (i.e. x >= WAD). Only right-shifts are used, so `k` is
 * always non-negative and `k*ln(2)` carries the correct sign; inputs below 1
 * would need a negative log, which this unsigned library deliberately refuses
 * (`LnUndefined`) instead of returning a wrapped value.
 *
 * Because m in [1,2) implies y in [0, 1/3), the truncation error after the y^9
 * term is bounded by y^11/11 < 5.2e-7 in real units — roughly 5e-7 relative on
 * ln(m), far inside the 0.1% tolerance the collateral tests assert.
 *
 * Every intermediate is scaled by WAD, so the whole library is pure integer
 * arithmetic and therefore deterministic across EVM clients.
 */
library FixedPointLog {
    /// @notice Fixed-point scale (1e18).
    uint256 internal constant WAD = 1e18;

    /// @notice ln(2) in WAD: 0.693147180559945309e18.
    uint256 internal constant LN2_WAD = 693147180559945309;

    /// @notice Reputation decay coefficient beta = 0.15 in WAD.
    uint256 internal constant BETA_WAD = 0.15e18;

    /// @notice Maximum collateral ratio, used for R = 0 (10_000 bps = 100%).
    uint256 internal constant ALPHA_MAX_BPS = 10_000;

    /// @notice Minimum collateral ratio floor (2_000 bps = 20%).
    uint256 internal constant ALPHA_MIN_BPS = 2_000;

    /// @notice BPS denominator.
    uint256 internal constant BPS_DENOMINATOR = 10_000;

    /**
     * @dev Above this reputation the curve is already deep in the floor
     *      (rate(207) < 20%), so we short-circuit. This also keeps
     *      `reputation * WAD` far away from overflow.
     */
    uint256 internal constant MAX_REPUTATION_INPUT = 1_000_000;

    error LnUndefined();

    /**
     * @notice Natural logarithm of `x`, where `x` is WAD-scaled (x = 1e18 means 1).
     * @dev Defined for x >= 1e18 only. ln is negative below that, and this
     *      library works in unsigned integers on purpose (reputation decay never
     *      needs a negative log), so a smaller input is a programming error
     *      rather than something to approximate. Reverting also keeps the range
     *      reduction honest: only the `x >= 2*WAD` branch exists, which shifts
     *      right and accumulates a POSITIVE `k`, so `k * LN2_WAD` is always the
     *      right sign.
     * @param x WAD-scaled number, must be >= WAD.
     * @return The WAD-scaled natural logarithm (0 for x = 1e18).
     */
    function lnWad(uint256 x) internal pure returns (uint256) {
        if (x < WAD) revert LnUndefined();

        // ---- Range reduction: bring x into [WAD, 2*WAD) ----
        // Each shift halves x, i.e. subtracts ln(2) from the result, so the
        // correction term below is +k * ln(2).
        uint256 k = 0;
        while (x >= 2 * WAD) {
            x >>= 1; // exact division by 2
            unchecked {
                ++k;
            }
        }

        // ---- ln(m) via the atanh series, y = (m-1)/(m+1) in [0, 1/3) ----
        uint256 y = ((x - WAD) * WAD) / (x + WAD);
        uint256 y2 = (y * y) / WAD;

        uint256 sum = y;
        uint256 term = y;

        unchecked {
            // y^3/3
            term = (term * y2) / WAD;
            sum += term / 3;
            // y^5/5
            term = (term * y2) / WAD;
            sum += term / 5;
            // y^7/7
            term = (term * y2) / WAD;
            sum += term / 7;
            // y^9/9
            term = (term * y2) / WAD;
            sum += term / 9;
        }

        return k * LN2_WAD + 2 * sum;
    }

    /**
     * @notice Collateral ratio in basis points for a given reputation score.
     * @param reputation Accumulated on-chain reputation R (integer, not WAD).
     * @return Collateral ratio in bps, clamped to [ALPHA_MIN_BPS, ALPHA_MAX_BPS].
     */
    function calcCollateralBps(uint256 reputation) internal pure returns (uint256) {
        if (reputation == 0) return ALPHA_MAX_BPS;
        if (reputation >= MAX_REPUTATION_INPUT) return ALPHA_MIN_BPS;

        // ln(1 + R), with (1 + R) scaled to WAD.
        uint256 ln1p = lnWad(WAD + reputation * WAD);

        // beta * ln(1 + R), WAD-scaled.
        uint256 decay = (BETA_WAD * ln1p) / WAD;

        // If the decay already exceeds 1, the curve is below the floor.
        if (decay >= WAD) return ALPHA_MIN_BPS;

        uint256 bps = ((WAD - decay) * BPS_DENOMINATOR) / WAD;

        if (bps < ALPHA_MIN_BPS) return ALPHA_MIN_BPS;
        if (bps > ALPHA_MAX_BPS) return ALPHA_MAX_BPS;
        return bps;
    }

    /**
     * @notice Required seller collateral for a given price and reputation.
     * @dev Rounds down, which favours the seller by at most 1 wei.
     */
    function calcCollateral(uint256 price, uint256 reputation) internal pure returns (uint256) {
        return (price * calcCollateralBps(reputation)) / BPS_DENOMINATOR;
    }
}
