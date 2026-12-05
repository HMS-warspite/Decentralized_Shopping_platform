/**
 * Protocol constants.
 *
 * `BUYER_DEPOSIT_BPS` used to be `250n`, i.e. 2.5% instead of 25%. Every "you
 * pay" figure in the UI is derived from it, so the typo silently under-quoted the
 * physical checkout by 10×. This test pins the value *and* the arithmetic.
 */

import { describe, expect, it } from 'vitest';
import { parseEther } from 'viem';

import { BPS_DENOMINATOR, BUYER_DEPOSIT_BPS, RATINGS, RATING_DELTA } from '@/config/constants';

describe('BUYER_DEPOSIT_BPS', () => {
  it('is 25%, not 2.5%', () => {
    expect(BUYER_DEPOSIT_BPS).toBe(2_500n);
    expect(Number(BUYER_DEPOSIT_BPS) / Number(BPS_DENOMINATOR)).toBeCloseTo(0.25, 10);
  });

  it('produces a quarter of the price for a 1 ETH order', () => {
    const price = parseEther('1');
    expect((price * BUYER_DEPOSIT_BPS) / BPS_DENOMINATOR).toBe(parseEther('0.25'));
  });

  it('matches the contract for an awkward price without rounding drift', () => {
    const price = parseEther('0.333');
    const deposit = (price * BUYER_DEPOSIT_BPS) / BPS_DENOMINATOR;
    // Integer maths: floor(price / 4), identical to Solidity's behaviour.
    expect(deposit).toBe(price / 4n);
  });
});

describe('rating table', () => {
  it('covers exactly the five selectable values', () => {
    expect([...RATINGS]).toEqual([1, 2, 3, 4, 5]);
    for (const rating of RATINGS) {
      expect(RATING_DELTA[rating]).toBeTypeOf('number');
    }
  });

  it('rewards 5 stars and punishes 1 star', () => {
    expect(RATING_DELTA[5]).toBeGreaterThan(0);
    expect(RATING_DELTA[1]).toBeLessThan(0);
    expect(RATING_DELTA[3]).toBe(0);
  });
});
