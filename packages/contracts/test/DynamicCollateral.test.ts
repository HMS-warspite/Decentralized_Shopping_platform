import { expect } from 'chai';
import { ethers } from 'hardhat';
import { deployProtocol, randomFieldElement } from './helpers/protocol';

/**
 * Innovation 1 — reputation-weighted dynamic collateral.
 *
 * Asserts the on-chain WAD fixed-point curve against the reference table in
 * whitepaper section 3.2.1, then exercises the reputation state machine, the
 * slashing path, and the marketplace integration.
 */
describe('DynamicCollateral — ln(1+R) curve and reputation engine', () => {
  describe('FixedPointLog', () => {
    let harness: any;

    before(async () => {
      harness = await (await ethers.getContractFactory('FixedPointLogHarness')).deploy();
      await harness.waitForDeployment();
    });

    it('charges 100% collateral for a brand-new seller (R = 0)', async () => {
      expect(await harness.calcCollateralBps(0)).to.equal(10_000);
    });

    it('matches the whitepaper table within 0.1%', async () => {
      // | R   | ln(1+R) | rate   | bps  |
      // | 10  | 2.398   | 64.03% | 6403 |
      // | 50  | 3.932   | 41.02% | 4102 |
      // | 150 | 5.017   | 24.74% | 2474 |
      const cases: Array<[number, number]> = [
        [10, 6403],
        [50, 4102],
        [150, 2474],
      ];

      for (const [reputation, expectedBps] of cases) {
        const actual = Number(await harness.calcCollateralBps(reputation));
        // 0.1% of 10_000 bps == 10 bps
        expect(Math.abs(actual - expectedBps), `R=${reputation}`).to.be.lessThanOrEqual(10);
      }
    });

    it('never drops below the 20% floor', async () => {
      expect(await harness.calcCollateralBps(207)).to.equal(2_000);
      expect(await harness.calcCollateralBps(300)).to.equal(2_000);
      expect(await harness.calcCollateralBps(1_000_000)).to.equal(2_000);
    });

    it('is monotonically non-increasing in reputation', async () => {
      let previous = 10_001;
      for (const reputation of [0, 1, 5, 10, 25, 50, 100, 150, 207, 400]) {
        const bps = Number(await harness.calcCollateralBps(reputation));
        expect(bps).to.be.lessThanOrEqual(previous);
        previous = bps;
      }
    });

    it('computes ln with WAD precision', async () => {
      expect(await harness.lnWad(2n * 10n ** 18n)).to.equal(693147180559945309n);

      // ln(e) should be ~1.0 with better than 1e-6 relative error.
      const lnE = await harness.lnWad(2718281828459045235n);
      expect(Math.abs(Number(lnE) - 1e18)).to.be.lessThan(1e12);

      // ln(1) is exactly 0 — the boundary of the domain.
      expect(await harness.lnWad(10n ** 18n)).to.equal(0n);
    });

    it('rejects inputs below 1 instead of returning a wrapped log', async () => {
      // ln is negative below 1 and this library is unsigned on purpose, so the
      // only safe answer is a revert. A wrong-sign `k * LN2_WAD` would silently
      // inflate the collateral ratio.
      await expect(harness.lnWad(10n ** 18n - 1n)).to.be.revertedWithCustomError(
        harness,
        'LnUndefined',
      );
      await expect(harness.lnWad(1n)).to.be.revertedWithCustomError(harness, 'LnUndefined');
      await expect(harness.lnWad(0n)).to.be.revertedWithCustomError(harness, 'LnUndefined');
    });

    it('scales collateral linearly with price', async () => {
      const price = ethers.parseEther('2');
      const bps = await harness.calcCollateralBps(50);
      expect(await harness.calcCollateral(price, 50)).to.equal((price * bps) / 10_000n);
    });
  });

  describe('ReputationEngine', () => {
    let engine: any;
    let sellerAddress: string;

    before(async () => {
      const [deployer, seller] = await ethers.getSigners();
      sellerAddress = seller.address;
      // The test acts as the core so the engine can be driven directly.
      engine = await (await ethers.getContractFactory('ReputationEngine')).deploy(deployer.address);
      await engine.waitForDeployment();
    });

    it('applies the 1..5 star deltas from the whitepaper', async () => {
      const s = sellerAddress;

      await engine.applyRating(s, 5);
      expect(await engine.reputationScore(s)).to.equal(15);
      await engine.applyRating(s, 5);
      expect(await engine.reputationScore(s)).to.equal(30);
      await engine.applyRating(s, 4);
      expect(await engine.reputationScore(s)).to.equal(38);
      await engine.applyRating(s, 3);
      expect(await engine.reputationScore(s)).to.equal(38);
      await engine.applyRating(s, 2);
      expect(await engine.reputationScore(s)).to.equal(23);
      await engine.applyRating(s, 1);
      expect(await engine.reputationScore(s)).to.equal(0);
      expect(await engine.reviewCount(s)).to.equal(6);
    });

    it('floors negative updates at zero', async () => {
      const s = sellerAddress;
      await engine.applyRating(s, 1); // 0 - 30 -> 0
      expect(await engine.reputationScore(s)).to.equal(0);
      await engine.applyRating(s, 2); // 0 - 15 -> 0
      expect(await engine.reputationScore(s)).to.equal(0);
    });

    it('rejects ratings outside 1..5', async () => {
      await expect(engine.applyRating(sellerAddress, 0)).to.be.revertedWithCustomError(
        engine,
        'InvalidRating',
      );
      await expect(engine.applyRating(sellerAddress, 6)).to.be.revertedWithCustomError(
        engine,
        'InvalidRating',
      );
    });

    it('slashes a seller to zero and counts the violation', async () => {
      const s = sellerAddress;
      await engine.applyRating(s, 5);
      await engine.applyRating(s, 5);
      expect(await engine.reputationScore(s)).to.equal(30);

      await expect(engine.slashSeller(s)).to.emit(engine, 'SellerSlashed').withArgs(s, 30, 1);

      expect(await engine.reputationScore(s)).to.equal(0);
      expect(await engine.slashedCount(s)).to.equal(1);
      // Slashing instantly restores the 100% collateral requirement.
      expect(await engine.collateralBps(s)).to.equal(10_000);
    });

    it('TC-DC-06: slashing R=150 rebounds the ratio to 100%', async () => {
      const [, , , , , veteran] = await ethers.getSigners();
      // 10 x 5 stars => R = 150 => rate(150) ~= 24.7%.
      for (let i = 0; i < 10; i++) await engine.applyRating(veteran.address, 5);
      expect(await engine.reputationScore(veteran.address)).to.equal(150n);

      const bps = Number(await engine.collateralBps(veteran.address));
      expect(Math.abs(bps - 2474)).to.be.lessThanOrEqual(5);

      await (await engine.slashSeller(veteran.address)).wait();
      expect(await engine.reputationScore(veteran.address)).to.equal(0n);
      expect(await engine.slashedCount(veteran.address)).to.equal(1n);
      // Instantly back to 100% collateral for the next order.
      expect(await engine.collateralBps(veteran.address)).to.equal(10_000);
    });

    it('lowers the collateral requirement as reputation grows', async () => {
      const [, , fresh] = await ethers.getSigners();
      expect(await engine.collateralBps(fresh.address)).to.equal(10_000);

      for (let i = 0; i < 4; i++) await engine.applyRating(fresh.address, 5); // R = 60
      const bps = Number(await engine.collateralBps(fresh.address));
      expect(bps).to.be.lessThan(4_200);
      expect(bps).to.be.greaterThan(2_000);
    });

    it('only lets the core write reputation', async () => {
      const [, , attacker] = await ethers.getSigners();
      await expect(
        engine.connect(attacker).applyRating(sellerAddress, 5),
      ).to.be.revertedWithCustomError(engine, 'NotCore');
      await expect(
        engine.connect(attacker).slashSeller(sellerAddress),
      ).to.be.revertedWithCustomError(engine, 'NotCore');
    });
  });

  describe('marketplace integration', () => {
    let core: any;
    let seller: any;
    let buyer: any;
    const price = ethers.parseEther('1');

    before(async () => {
      ({ core, seller, buyer } = await deployProtocol());
      await (await core.connect(seller).listPhysicalProduct(price, 5, 'ipfs://meta')).wait();
    });

    it('quotes 100% collateral for a seller with no history', async () => {
      expect(await core.previewCollateral(seller.address, price)).to.equal(price);
    });

    it('requires the exact dynamic collateral on accept', async () => {
      await (
        await core.connect(buyer).createPhysicalOrder(
          1,
          ethers.Wallet.createRandom().address,
          `0x02${'0'.repeat(64)}`,
          0,
          randomFieldElement(),
          'ipfs://shipping',
          { value: price + price / 4n },
        )
      ).wait();

      await expect(
        core.connect(seller).acceptPhysicalOrder(1, { value: price / 2n }),
      ).to.be.revertedWithCustomError(core, 'InsufficientCollateral');

      await expect(core.connect(seller).acceptPhysicalOrder(1, { value: price })).to.emit(
        core,
        'OrderAccepted',
      );
    });
  });
});
