import { expect } from 'chai';
import { ethers } from 'hardhat';
import { deployProtocol, increaseTime, randomFieldElement } from './helpers/protocol';

/**
 * Security matrix — reentrancy, timeout liveness, authorisation and the
 * zero-commission invariant.
 *
 * These are the failure modes that would be catastrophic in production:
 *   - a stuck order (deadlock) locking user funds forever,
 *   - a reentrant withdrawal draining the vault,
 *   - a non-participant driving another user's order,
 *   - the protocol silently retaining ETH.
 */

const PRICE = ethers.parseEther('1');
const ACCEPT_TIMEOUT = 86_400; // 1 day
const SHIP_TIMEOUT = 259_200; // 3 days
const DELIVERY_TIMEOUT = 604_800; // 7 days
const EPK = `0x02${'4'.repeat(64)}`;

describe('SecurityAttacks — liveness, authorisation, reentrancy, zero commission', () => {
  let ctx: Awaited<ReturnType<typeof deployProtocol>>;

  beforeEach(async () => {
    ctx = await deployProtocol();
    await (await ctx.core.connect(ctx.seller).listPhysicalProduct(PRICE, 50, 'ipfs://meta')).wait();
  });

  async function createOrder(): Promise<bigint> {
    const { core, buyer } = ctx;
    const orderId = await core.nextOrderId();
    await (
      await core.connect(buyer).createPhysicalOrder(
        1,
        ethers.Wallet.createRandom().address,
        EPK,
        0,
        randomFieldElement(),
        'ipfs://shipping',
        { value: PRICE + PRICE / 4n },
      )
    ).wait();
    return orderId;
  }

  describe('timeout liveness (no deadlock)', () => {
    it('refunds the buyer when the seller never accepts', async () => {
      const { core, buyer, seller, vault } = ctx;
      const orderId = await createOrder();

      await expect(core.connect(buyer).cancelUnaccepted(orderId)).to.be.revertedWithCustomError(
        core,
        'TimeoutNotExpired',
      );

      await increaseTime(ACCEPT_TIMEOUT + 1);

      await expect(core.connect(buyer).cancelUnaccepted(orderId)).to.emit(core, 'OrderRefunded');

      expect((await core.getOrder(orderId)).status).to.equal(5n); // Refunded
      // price + 25% deposit returned, no reputation damage for a no-show.
      expect(await vault.pendingWithdrawals(buyer.address)).to.equal(PRICE + PRICE / 4n);
      expect(await ctx.engine.reputationScore(seller.address)).to.equal(0n);
      expect(await ctx.engine.slashedCount(seller.address)).to.equal(0n);
    });

    it('refunds the buyer and penalises a seller who accepts but never ships', async () => {
      const { core, buyer, seller, vault, engine } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();

      await expect(core.connect(buyer).cancelUnshipped(orderId)).to.be.revertedWithCustomError(
        core,
        'TimeoutNotExpired',
      );

      await increaseTime(SHIP_TIMEOUT + 1);
      await (await core.connect(buyer).cancelUnshipped(orderId)).wait();

      expect((await core.getOrder(orderId)).status).to.equal(6n); // Slashed
      // price + deposit + the seller's collateral all go to the buyer.
      expect(await vault.pendingWithdrawals(buyer.address)).to.equal(
        PRICE + PRICE / 4n + PRICE,
      );
      expect(await engine.slashedCount(seller.address)).to.equal(1n);
    });

    it('auto-completes when the buyer never confirms delivery', async () => {
      const { core, buyer, seller, vault } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();

      await expect(core.claimDeliveryTimeout(orderId)).to.be.revertedWithCustomError(
        core,
        'TimeoutNotReached',
      );

      await increaseTime(DELIVERY_TIMEOUT + 1);
      const stealthAddress = (await core.getOrder(orderId)).stealthAddress;
      await (await core.claimDeliveryTimeout(orderId)).wait();

      expect((await core.getOrder(orderId)).status).to.equal(4n); // Completed
      expect(await vault.stealthBalances(stealthAddress)).to.equal(PRICE * 2n);
    });

    it('rejects a physical cancel on a digital order and vice versa', async () => {
      const { core, seller } = ctx;
      await (
        await core.connect(seller).listDigitalProduct(PRICE, 5, 'ipfs://digital', {
          plainRoot: ethers.hexlify(ethers.randomBytes(32)),
          encRoot: ethers.hexlify(ethers.randomBytes(32)),
          keyHash: ethers.hexlify(ethers.randomBytes(32)),
          bmtDepth: 3,
          encryptedFileCID: 'ipfs://bmt',
        })
      ).wait();

      const digitalId = await core.nextOrderId();
      await (
        await core.connect(ctx.buyer).createDigitalOrder(
          2,
          ethers.Wallet.createRandom().address,
          EPK,
          0,
          randomFieldElement(),
          { value: PRICE },
        )
      ).wait();

      await expect(core.connect(ctx.buyer).cancelUnshipped(digitalId)).to.be.revertedWithCustomError(
        core,
        'WrongTrack',
      );
    });
  });

  describe('authorisation', () => {
    it('rejects a non-seller accepting an order', async () => {
      const { core, attacker } = ctx;
      const orderId = await createOrder();
      await expect(
        core.connect(attacker).acceptPhysicalOrder(orderId, { value: PRICE }),
      ).to.be.revertedWithCustomError(core, 'NotSeller');
    });

    it('rejects a non-buyer confirming delivery', async () => {
      const { core, seller, attacker } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();

      await expect(core.connect(attacker).confirmDelivery(orderId)).to.be.revertedWithCustomError(
        core,
        'NotBuyer',
      );
    });

    it('rejects a non-seller shipping', async () => {
      const { core, seller, attacker } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();

      await expect(
        core.connect(attacker).markShipped(orderId, 'ipfs://fake'),
      ).to.be.revertedWithCustomError(core, 'NotSeller');
    });

    it('rejects a self-trade (seller buying their own product)', async () => {
      const { core, seller } = ctx;
      await expect(
        core.connect(seller).createPhysicalOrder(
          1,
          ethers.Wallet.createRandom().address,
          EPK,
          0,
          randomFieldElement(),
          'ipfs://self',
          { value: PRICE + PRICE / 4n },
        ),
      ).to.be.revertedWithCustomError(core, 'SelfTrade');
    });

    it('rejects an incorrect payment amount', async () => {
      const { core, buyer } = ctx;
      await expect(
        core.connect(buyer).createPhysicalOrder(
          1,
          ethers.Wallet.createRandom().address,
          EPK,
          0,
          randomFieldElement(),
          'ipfs://shipping',
          { value: PRICE },
        ),
      ).to.be.revertedWithCustomError(core, 'IncorrectPayment');
    });

    it('rejects a commitment that is not a BN254 field element', async () => {
      const { core, buyer } = ctx;
      // 0xff..ff is far above the scalar field and would fail at settlement.
      await expect(
        core.connect(buyer).createPhysicalOrder(
          1,
          ethers.Wallet.createRandom().address,
          EPK,
          0,
          `0x${'ff'.repeat(32)}`,
          'ipfs://shipping',
          { value: PRICE + PRICE / 4n },
        ),
      ).to.be.revertedWithCustomError(core, 'InvalidCommitment');
    });

    it('rejects state transitions out of order', async () => {
      const { core, seller, buyer } = ctx;
      const orderId = await createOrder();

      // Cannot ship before accepting.
      await expect(
        core.connect(seller).markShipped(orderId, 'ipfs://proof'),
      ).to.be.revertedWithCustomError(core, 'InvalidState');

      // Cannot confirm before shipping.
      await expect(core.connect(buyer).confirmDelivery(orderId)).to.be.revertedWithCustomError(
        core,
        'InvalidState',
      );
    });

    it('rejects operations on unknown ids', async () => {
      const { core, buyer } = ctx;
      await expect(core.connect(buyer).confirmDelivery(999n)).to.be.revertedWithCustomError(
        core,
        'UnknownOrder',
      );
      await expect(core.getProduct(999n)).to.be.revertedWithCustomError(core, 'UnknownProduct');
    });

    it('only the deployer can wire the tree, and only once', async () => {
      const { tree, attacker, core } = ctx;
      await expect(tree.connect(attacker).setCore(attacker.address)).to.be.revertedWithCustomError(
        tree,
        'NotDeployer',
      );
      await expect(
        tree.setCore(await core.getAddress()),
      ).to.be.revertedWithCustomError(tree, 'AlreadyWired');
    });
  });

  describe('reentrancy', () => {
    it('cannot double-withdraw through a malicious receiver', async () => {
      const { core, vault, buyer } = ctx;

      const attacker = await (
        await ethers.getContractFactory('ReentrantReceiver')
      ).deploy(await core.getAddress(), await vault.getAddress(), EPK);
      await attacker.waitForDeployment();
      const attackerAddress = await attacker.getAddress();

      // Fund the attacker so it can behave like a real buyer.
      await ethers.provider.send('hardhat_setBalance', [
        attackerAddress,
        ethers.toBeHex(ethers.parseEther('10')),
      ]);

      await (
        await attacker.placeOrder(1, randomFieldElement(), {
          value: PRICE + PRICE / 4n,
        })
      ).wait();

      await increaseTime(ACCEPT_TIMEOUT + 1);
      await (await attacker.cancel()).wait();

      const credited = await vault.pendingWithdrawals(attackerAddress);
      expect(credited).to.equal(PRICE + PRICE / 4n);

      const before = await ethers.provider.getBalance(attackerAddress);
      await (await attacker.withdraw()).wait();
      const after = await ethers.provider.getBalance(attackerAddress);

      // The reentrant callback fired but the vault paid out exactly once.
      expect(await attacker.reentryAttempted()).to.equal(true);
      expect(await attacker.reentryBlocked()).to.equal(true);
      expect(after - before).to.equal(credited);
      expect(await vault.pendingWithdrawals(attackerAddress)).to.equal(0n);

      // Keep the unused signer referenced so the fixture stays symmetric.
      expect(buyer.address).to.be.a('string');
    });
  });

  describe('escrow accounting', () => {
    it('escrows exactly the in-flight amount and ends at zero', async () => {
      const { core, seller, buyer } = ctx;
      const coreAddress = await core.getAddress();
      const deposit = PRICE / 4n;

      expect(await ethers.provider.getBalance(coreAddress)).to.equal(0n);

      const orderId = await createOrder();
      // The core escrows the buyer's payment until the order resolves, because
      // it must be able to route it either to the seller (settle) or back to the
      // buyer (refund/slash).
      expect(await ethers.provider.getBalance(coreAddress)).to.equal(PRICE + deposit);

      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();
      expect(await ethers.provider.getBalance(coreAddress)).to.equal(PRICE * 2n + deposit);

      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
      await (await core.connect(buyer).confirmDelivery(orderId)).wait();

      // Everything has been forwarded to the vault; the core keeps nothing.
      expect(await ethers.provider.getBalance(coreAddress)).to.equal(0n);
    });

    it('leaves nothing behind after a slash', async () => {
      const { core, seller, buyer } = ctx;
      const coreAddress = await core.getAddress();

      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
      await (await core.connect(buyer).triggerMutuallyAssuredSlash(orderId)).wait();

      expect((await core.getOrder(orderId)).status).to.equal(6n); // Slashed
      expect(await ethers.provider.getBalance(coreAddress)).to.equal(0n);
      // Buyer got the price back, the two deposits were burned.
      expect(await ctx.vault.pendingWithdrawals(buyer.address)).to.equal(PRICE);
    });

    it('has no owner, fee collector or privileged withdrawal path', async () => {
      const { core } = ctx;
      const names = core.interface.fragments
        .filter((f: any) => f.type === 'function')
        .map((f: any) => f.name.toLowerCase());

      for (const forbidden of [
        'owner',
        'withdrawall',
        'sweep',
        'setfee',
        'collectfee',
        'setplatformfee',
        'transferownership',
      ]) {
        expect(names).to.not.include(forbidden);
      }
    });
  });
});
