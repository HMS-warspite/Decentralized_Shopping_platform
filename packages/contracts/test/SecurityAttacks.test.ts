import { expect } from 'chai';
import { ethers } from 'hardhat';
import {
  buildIdentityMessage,
  deriveIdentityKeys,
  deriveStealthAddress,
  generateStealthMetaAddress,
  scanAndRecoverStealthKey,
  signStealthWithdrawalEIP712,
  stealthWithdrawalDomain,
} from '@shadow-bazaar/shared-crypto';
import { keccak256, toUtf8Bytes } from 'ethers';
import {
  buildPlaintextBMT,
  encryptBMT,
  verifyDecryptedBMT,
} from '@shadow-bazaar/shared-crypto';
import { deployProtocol, increaseTime, now, randomFieldElement } from './helpers/protocol';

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

  const CHAIN_ID = 31337;
  let sellerKeys: ReturnType<typeof deriveIdentityKeys>;
  let sellerMeta: ReturnType<typeof generateStealthMetaAddress>;

  before(async () => {
    // The seller account is stable across deployments, so its identity keys can
    // be derived once and reused by the stealth-payout reentrancy case.
    const [, seller] = await ethers.getSigners();
    const signature = await seller.signMessage(buildIdentityMessage(CHAIN_ID, seller.address));
    sellerKeys = deriveIdentityKeys(signature, CHAIN_ID, seller.address);
    sellerMeta = generateStealthMetaAddress(sellerKeys.pSpend, sellerKeys.pView);
  });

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
      const stockBefore = (await core.getProduct(1)).stock;
      const orderId = await createOrder();
      // The unit is reserved as soon as the order exists.
      expect((await core.getProduct(1)).stock).to.equal(stockBefore - 1n);

      await expect(core.connect(buyer).cancelUnaccepted(orderId)).to.be.revertedWithCustomError(
        core,
        'TimeoutNotReached',
      );

      await increaseTime(ACCEPT_TIMEOUT + 1);

      await expect(core.connect(buyer).cancelUnaccepted(orderId)).to.emit(core, 'OrderRefunded');

      expect((await core.getOrder(orderId)).status).to.equal(5n); // Refunded
      // price + 25% deposit returned, no reputation damage for a no-show.
      expect(await vault.pendingWithdrawals(buyer.address)).to.equal(PRICE + PRICE / 4n);
      expect(await ctx.engine.reputationScore(seller.address)).to.equal(0n);
      expect(await ctx.engine.slashedCount(seller.address)).to.equal(0n);
      // TC-SEC-02: the reserved unit must come back, otherwise a buyer could
      // permanently exhaust a listing for free by opening orders and waiting.
      expect((await core.getProduct(1)).stock).to.equal(stockBefore);
    });

    it('TC-SEC-02b: a buyer cannot drain stock by cycling orders to timeout', async () => {
      const { core, buyer, seller } = ctx;
      // Listing with a single unit, i.e. the cheapest possible griefing target.
      await (await core.connect(seller).listPhysicalProduct(PRICE, 1, 'ipfs://scarce')).wait();
      const productId = 2n;
      expect((await core.getProduct(productId)).stock).to.equal(1n);

      // Three full reserve -> timeout -> refund cycles.
      for (let i = 0; i < 3; i++) {
        const orderId = await core.nextOrderId();
        await (
          await core.connect(buyer).createPhysicalOrder(
            productId,
            ethers.Wallet.createRandom().address,
            EPK,
            0,
            randomFieldElement(),
            'ipfs://s',
            { value: PRICE + PRICE / 4n },
          )
        ).wait();
        expect((await core.getProduct(productId)).stock).to.equal(0n);
        await increaseTime(ACCEPT_TIMEOUT + 1);
        await (await core.connect(buyer).cancelUnaccepted(orderId)).wait();
        expect((await core.getProduct(productId)).stock).to.equal(1n);
      }

      // The listing is still purchasable after the griefing attempts.
      const finalOrder = await core.nextOrderId();
      await (
        await core.connect(buyer).createPhysicalOrder(
          productId,
          ethers.Wallet.createRandom().address,
          EPK,
          0,
          randomFieldElement(),
          'ipfs://s',
          { value: PRICE + PRICE / 4n },
        )
      ).wait();
      expect((await core.getOrder(finalOrder)).status).to.equal(0n); // Paid
      expect((await core.getProduct(productId)).stock).to.equal(0n);
    });

    it('refunds the buyer and penalises a seller who accepts but never ships', async () => {
      const { core, buyer, seller, vault, engine } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();

      await expect(core.connect(buyer).cancelUnshipped(orderId)).to.be.revertedWithCustomError(
        core,
        'TimeoutNotReached',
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
        await core.connect(seller).listDigitalProduct(PRICE, 1, 'ipfs://digital', {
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
        'InvalidProductType',
      );
    });
  });

  describe('authorisation', () => {
    it('rejects a non-seller accepting an order', async () => {
      const { core, attacker } = ctx;
      const orderId = await createOrder();
      await expect(
        core.connect(attacker).acceptPhysicalOrder(orderId, { value: PRICE }),
      ).to.be.revertedWithCustomError(core, 'OnlySeller');
    });

    it('rejects a non-buyer confirming delivery', async () => {
      const { core, seller, attacker } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();

      await expect(core.connect(attacker).confirmDelivery(orderId)).to.be.revertedWithCustomError(
        core,
        'OnlyBuyer',
      );
    });

    it('rejects a non-seller shipping', async () => {
      const { core, seller, attacker } = ctx;
      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();

      await expect(
        core.connect(attacker).markShipped(orderId, 'ipfs://fake'),
      ).to.be.revertedWithCustomError(core, 'OnlySeller');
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
      ).to.be.revertedWithCustomError(core, 'CannotBuyOwnProduct');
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
      ).to.be.revertedWithCustomError(core, 'InvalidOrderStatus');

      // Cannot confirm before shipping.
      await expect(core.connect(buyer).confirmDelivery(orderId)).to.be.revertedWithCustomError(
        core,
        'InvalidOrderStatus',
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

    it('refuses to wire the tree to the zero address', async () => {
      // Wiring is one-shot, so a zero address would brick `insert` forever.
      // Use a fresh, still-unwired tree: the shared one is already attached.
      const PoseidonT3 = await (await ethers.getContractFactory('PoseidonT3')).deploy();
      await PoseidonT3.waitForDeployment();
      const freshTree = await (
        await ethers.getContractFactory('IncrementalPoseidonTree', {
          libraries: { PoseidonT3: await PoseidonT3.getAddress() },
        })
      ).deploy();

      await expect(freshTree.setCore(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        freshTree,
        'ZeroAddress',
      );
      // Still unwired, so the real core can be attached afterwards.
      expect(await freshTree.core()).to.equal(ethers.ZeroAddress);

      const { core } = ctx;
      await (await freshTree.setCore(await core.getAddress())).wait();
      expect(await freshTree.core()).to.equal(await core.getAddress());
    });
  });

  describe('reentrancy', () => {
    /**
     * Builds an attacker that holds BOTH a pending balance and a stealth
     * balance, so the reentrant call targets a different bucket than the one
     * being paid out. That isolates the ReentrancyGuard from the CEI zeroing
     * (which alone would already stop a same-bucket double spend).
     */
    async function deployLoadedAttacker() {
      const { core, vault, seller } = ctx;
      const attacker = await (
        await ethers.getContractFactory('MockReentrantAttacker')
      ).deploy(await core.getAddress(), await vault.getAddress(), EPK);
      await attacker.waitForDeployment();
      const attackerAddress = await attacker.getAddress();

      await ethers.provider.send('hardhat_setBalance', [
        attackerAddress,
        ethers.toBeHex(ethers.parseEther('20')),
      ]);

      // Order A: will be cancelled, producing a pending balance.
      await (await attacker.placeOrder(1, randomFieldElement(), { value: PRICE + PRICE / 4n })).wait();
      const orderA = await attacker.orderId();

      // Order B: will complete, producing a stealth balance on the attacker.
      await (await attacker.placeOrder(1, randomFieldElement(), { value: PRICE + PRICE / 4n })).wait();
      const orderB = await attacker.orderId();

      const collateral = await core.previewCollateral(seller.address, PRICE);
      await (await core.connect(seller).acceptPhysicalOrder(orderB, { value: collateral })).wait();
      await (await core.connect(seller).markShipped(orderB, 'ipfs://proof')).wait();
      await (await attacker.confirmOrder(orderB)).wait();

      await increaseTime(ACCEPT_TIMEOUT + 1);
      await (await attacker.cancelOrder(orderA)).wait();

      return { attacker, attackerAddress, orderA, orderB };
    }

    it('cannot double-withdraw through a malicious receiver (TC-SEC-08)', async () => {
      const { vault } = ctx;
      const { attacker, attackerAddress } = await deployLoadedAttacker();

      const pending = await vault.pendingWithdrawals(attackerAddress);
      const stealth = await vault.stealthBalances(attackerAddress);
      expect(pending).to.be.greaterThan(0);
      expect(stealth).to.be.greaterThan(0);

      await (await attacker.withdrawStealth()).wait();

      // The callback fired, was blocked, and neither bucket was drained twice.
      expect(await attacker.reentryAttempted()).to.equal(true);
      expect(await attacker.reentryBlocked()).to.equal(true);
      expect(await vault.stealthBalances(attackerAddress)).to.equal(0n);
      expect(await vault.pendingWithdrawals(attackerAddress)).to.equal(pending);
    });

    it('cannot re-enter while receiving a signed stealth payout (TC-SEC-09)', async () => {
      const { vault, seller, relayer } = ctx;
      const { attacker, attackerAddress } = await deployLoadedAttacker();

      const pending = await vault.pendingWithdrawals(attackerAddress);
      expect(pending).to.be.greaterThan(0);

      // Give the seller a stealth balance, then route its payout to the attacker
      // so the attacker's receive() hook fires mid-withdrawal.
      const derived = deriveStealthAddress(sellerMeta.spendingPubKey, sellerMeta.viewingPubKey);
      const orderId = await ctx.core.nextOrderId();
      await (
        await ctx.core.connect(ctx.buyer).createPhysicalOrder(
          1,
          derived.stealthAddress,
          derived.ephemeralPubKey,
          derived.viewTag,
          randomFieldElement(),
          'ipfs://shipping',
          { value: PRICE + PRICE / 4n },
        )
      ).wait();
      await (
        await ctx.core.connect(seller).acceptPhysicalOrder(orderId, {
          value: await ctx.core.previewCollateral(seller.address, PRICE),
        })
      ).wait();
      await (await ctx.core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
      await (await ctx.core.connect(ctx.buyer).confirmDelivery(orderId)).wait();

      const balance = await vault.stealthBalances(derived.stealthAddress);
      const domain = stealthWithdrawalDomain(CHAIN_ID, await vault.getAddress());
      const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [
        {
          stealthAddress: derived.stealthAddress,
          ephemeralPubKey: derived.ephemeralPubKey,
          viewTag: derived.viewTag,
        },
      ])[0];

      const payload = {
        stealthAddress: derived.stealthAddress,
        recipient: attackerAddress,
        amount: balance,
        relayerFee: 0n,
        nonce: 0n,
        deadline: BigInt((await now()) + 3600),
      };
      const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, payload);

      await (await vault.connect(relayer).withdrawWithSignature(payload, signature)).wait();

      expect(await attacker.reentryAttempted()).to.equal(true);
      expect(await attacker.reentryBlocked()).to.equal(true);
      // The attacker received the payout once and its own pending balance is intact.
      expect(await vault.pendingWithdrawals(attackerAddress)).to.equal(pending);
    });
  });

  describe('pull-over-push: rejecting recipients cannot brick an order (TC-SEC-10)', () => {
    it('settles normally even when the buyer rejects ETH', async () => {
      const { core, seller, vault } = ctx;
      const reverter = await (
        await ethers.getContractFactory('MockRevertOnReceive')
      ).deploy(await core.getAddress(), await vault.getAddress(), EPK);
      await reverter.waitForDeployment();
      const reverterAddress = await reverter.getAddress();

      await ethers.provider.send('hardhat_setBalance', [
        reverterAddress,
        ethers.toBeHex(ethers.parseEther('10')),
      ]);

      await (await reverter.placeOrder(1, randomFieldElement(), { value: PRICE + PRICE / 4n })).wait();
      const orderId = await reverter.orderId();

      await (
        await core.connect(seller).acceptPhysicalOrder(orderId, {
          value: await core.previewCollateral(seller.address, PRICE),
        })
      ).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();

      // Settlement credits the buyer instead of pushing ETH, so it cannot revert.
      await (await reverter.confirm()).wait();
      expect((await core.getOrder(orderId)).status).to.equal(4n); // Completed
      expect(await vault.pendingWithdrawals(reverterAddress)).to.equal(PRICE / 4n);

      // Only the malicious contract's own withdrawal fails.
      await expect(reverter.withdrawPending()).to.be.revertedWithCustomError(vault, 'EthTransferFailed');
    });

    it('auto-settles on delivery timeout even when the buyer rejects ETH', async () => {
      const { core, seller } = ctx;
      const reverter = await (
        await ethers.getContractFactory('MockRevertOnReceive')
      ).deploy(await core.getAddress(), await ctx.vault.getAddress(), EPK);
      await reverter.waitForDeployment();
      await ethers.provider.send('hardhat_setBalance', [
        await reverter.getAddress(),
        ethers.toBeHex(ethers.parseEther('10')),
      ]);

      await (await reverter.placeOrder(1, randomFieldElement(), { value: PRICE + PRICE / 4n })).wait();
      const orderId = await reverter.orderId();
      await (
        await core.connect(seller).acceptPhysicalOrder(orderId, {
          value: await core.previewCollateral(seller.address, PRICE),
        })
      ).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();

      await increaseTime(DELIVERY_TIMEOUT + 1);
      await (await core.connect(ctx.attacker).claimDeliveryTimeout(orderId)).wait();
      expect((await core.getOrder(orderId)).status).to.equal(4n);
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
      const burnAddress = await core.BURN_ADDRESS();
      const burnedBefore = await ethers.provider.getBalance(burnAddress);

      const orderId = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
      await (await core.connect(buyer).triggerMutuallyAssuredSlash(orderId)).wait();

      expect((await core.getOrder(orderId)).status).to.equal(6n); // Slashed
      expect(await ethers.provider.getBalance(coreAddress)).to.equal(0n);

      // TC-SEC-05: the price is burned together with both deposits. Refunding
      // the price here would let a buyer who DID receive a genuine item keep it
      // for the cost of the 25% deposit alone (a guaranteed 0.75 P arbitrage),
      // so an honest confirmation must be the strictly dominant strategy.
      const burned = (await ethers.provider.getBalance(burnAddress)) - burnedBefore;
      expect(burned).to.equal(PRICE + PRICE / 4n + PRICE);
      expect(await ctx.vault.pendingWithdrawals(buyer.address)).to.equal(0n);
    });

    it('TC-SEC-05b: false accusation is strictly worse than confirming delivery', async () => {
      const { core, seller, buyer, vault } = ctx;
      const burnAddress = await core.BURN_ADDRESS();

      // --- Path A: honest confirmation -> buyer gets the deposit back, 0 net.
      const honestOrder = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(honestOrder, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(honestOrder, 'ipfs://proof')).wait();
      const pendingBeforeHonest = await vault.pendingWithdrawals(buyer.address);
      await (await core.connect(buyer).confirmDelivery(honestOrder)).wait();
      const honestNet = (await vault.pendingWithdrawals(buyer.address)) - pendingBeforeHonest;
      expect(honestNet).to.equal(PRICE / 4n); // deposit refunded, price went to the seller

      // --- Path B: false accusation -> buyer loses the whole price + deposit.
      const burnBefore = await ethers.provider.getBalance(burnAddress);
      const pendingBeforeSlash = await vault.pendingWithdrawals(buyer.address);
      const slashOrder = await createOrder();
      await (await core.connect(seller).acceptPhysicalOrder(slashOrder, { value: PRICE })).wait();
      await (await core.connect(seller).markShipped(slashOrder, 'ipfs://proof')).wait();
      await (await core.connect(buyer).triggerMutuallyAssuredSlash(slashOrder)).wait();

      const slashNet = (await vault.pendingWithdrawals(buyer.address)) - pendingBeforeSlash;
      expect(slashNet).to.equal(0n);
      expect((await ethers.provider.getBalance(burnAddress)) - burnBefore).to.equal(
        PRICE + PRICE / 4n + PRICE,
      );

      // Honest confirmation returns +0.25 P; a false accusation returns 0 while
      // the buyer already paid P for goods worth P. Confirming dominates.
      expect(honestNet).to.be.greaterThan(slashNet);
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

/**
 * Remaining acceptance cases: RBAC on listing, extreme input bounds, and the
 * end-to-end ETH conservation invariant that proves the 0% commission design.
 */
describe('SecurityAttacks — listing RBAC, bounds and conservation', () => {
  let ctx: Awaited<ReturnType<typeof deployProtocol>>;
  const PRICE_1 = ethers.parseEther('1');
  const DEPOSIT_1 = PRICE_1 / 4n;

  beforeEach(async () => {
    ctx = await deployProtocol();
  });

  it('TC-SEC-06: only the seller may toggle a listing', async () => {
    const { core, seller, attacker } = ctx;
    await (await core.connect(seller).listPhysicalProduct(PRICE_1, 5, 'ipfs://m')).wait();

    await expect(
      core.connect(attacker).toggleProductStatus(1),
    ).to.be.revertedWithCustomError(core, 'OnlySeller');

    await expect(core.connect(seller).toggleProductStatus(1)).to.emit(core, 'ProductStatusChanged');
  });

  it('TC-SEC-11: rejects degenerate listings and depleted stock', async () => {
    const { core, seller, buyer } = ctx;

    await expect(
      core.connect(seller).listPhysicalProduct(0, 5, 'ipfs://m'),
    ).to.be.revertedWithCustomError(core, 'ZeroAmount');
    await expect(
      core.connect(seller).listPhysicalProduct(PRICE_1, 0, 'ipfs://m'),
    ).to.be.revertedWithCustomError(core, 'ZeroAmount');

    // Inactive listing cannot be ordered.
    await (await core.connect(seller).listPhysicalProduct(PRICE_1, 5, 'ipfs://m')).wait();
    await (await core.connect(seller).toggleProductStatus(1)).wait();
    await expect(
      core.connect(buyer).createPhysicalOrder(
        1,
        ethers.Wallet.createRandom().address,
        EPK,
        0,
        randomFieldElement(),
        'ipfs://s',
        { value: PRICE_1 + DEPOSIT_1 },
      ),
    ).to.be.revertedWithCustomError(core, 'ProductInactive');

    // Reactivate, sell out, then fail with OutOfStock.
    await (await core.connect(seller).toggleProductStatus(1)).wait();
    await (await core.connect(seller).listPhysicalProduct(PRICE_1, 1, 'ipfs://m2')).wait();
    await (
      await core.connect(buyer).createPhysicalOrder(
        2,
        ethers.Wallet.createRandom().address,
        EPK,
        0,
        randomFieldElement(),
        'ipfs://s',
        { value: PRICE_1 + DEPOSIT_1 },
      )
    ).wait();

    await expect(
      core.connect(buyer).createPhysicalOrder(
        2,
        ethers.Wallet.createRandom().address,
        EPK,
        0,
        randomFieldElement(),
        'ipfs://s',
        { value: PRICE_1 + DEPOSIT_1 },
      ),
    ).to.be.revertedWithCustomError(core, 'OutOfStock');
  });

  it('TC-SEC-12: conserves every wei across a mixed workload', async () => {
    const { core, seller, buyer, vault } = ctx;
    const coreAddress = await core.getAddress();
    const vaultAddress = await vault.getAddress();
    const burnAddress = await core.BURN_ADDRESS();

    await (await core.connect(seller).listPhysicalProduct(PRICE_1, 20, 'ipfs://m')).wait();

    // 0x...dEaD is shared by every test in this file, so measure the delta.
    const burnBefore = await ethers.provider.getBalance(burnAddress);

    // --- 1. physical happy path -----------------------------------------
    {
      const orderId = await core.nextOrderId();
      const stealth = ethers.Wallet.createRandom().address;
      await (
        await core.connect(buyer).createPhysicalOrder(
          1, stealth, EPK, 0, randomFieldElement(), 'ipfs://s',
          { value: PRICE_1 + DEPOSIT_1 },
        )
      ).wait();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: PRICE_1 })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://p')).wait();
      await (await core.connect(buyer).confirmDelivery(orderId)).wait();
    }

    // --- 2. physical timeout refund --------------------------------------
    {
      await (
        await core.connect(buyer).createPhysicalOrder(
          1,
          ethers.Wallet.createRandom().address,
          EPK,
          0,
          randomFieldElement(),
          'ipfs://s',
          { value: PRICE_1 + DEPOSIT_1 },
        )
      ).wait();
      const orderId = (await core.nextOrderId()) - 1n;
      await increaseTime(ACCEPT_TIMEOUT + 1);
      await (await core.connect(buyer).cancelUnaccepted(orderId)).wait();
    }

    // --- 3. physical mutual assured destruction --------------------------
    {
      const orderId = await core.nextOrderId();
      await (
        await core.connect(buyer).createPhysicalOrder(
          1, ethers.Wallet.createRandom().address, EPK, 0, randomFieldElement(), 'ipfs://s',
          { value: PRICE_1 + DEPOSIT_1 },
        )
      ).wait();
      await (await core.connect(seller).acceptPhysicalOrder(orderId, {
        value: await core.previewCollateral(seller.address, PRICE_1),
      })).wait();
      await (await core.connect(seller).markShipped(orderId, 'ipfs://p')).wait();
      await (await core.connect(buyer).triggerMutuallyAssuredSlash(orderId)).wait();
    }

    // --- 4. digital FairSwap fraud conviction ----------------------------
    {
      const key = keccak256(toUtf8Bytes('conservation'));
      const file = Uint8Array.from({ length: 200 }, (_, i) => i & 0xff);
      const plaintext = buildPlaintextBMT(file);
      const encrypted = encryptBMT(plaintext.nodes, key, { tamperIndex: 1 });

      const productId = await core.nextProductId();
      await (
        await core.connect(seller).listDigitalProduct(PRICE_1, 1, 'ipfs://d', {
          plainRoot: plaintext.plainRoot,
          encRoot: encrypted.encRoot,
          keyHash: encrypted.keyHash,
          bmtDepth: plaintext.depth,
          encryptedFileCID: 'ipfs://d-bmt',
        })
      ).wait();

      const orderId = await core.nextOrderId();
      await (
        await core.connect(buyer).createDigitalOrder(
          productId, ethers.Wallet.createRandom().address, EPK, 0, randomFieldElement(),
          { value: PRICE_1 },
        )
      ).wait();
      await (await core.connect(seller).acceptDigitalOrder(orderId, {
        value: await core.previewCollateral(seller.address, PRICE_1),
      })).wait();
      await (await core.connect(seller).revealDigitalKey(orderId, key)).wait();

      const detection = verifyDecryptedBMT(encrypted.encNodes, key, plaintext.plainRoot);
      if (detection.valid || detection.fraudType !== 'ROOT') throw new Error('expected ROOT fraud');
      await (
        await core.connect(buyer).submitRootFraudProof(
          orderId,
          detection.proof.encNode,
          detection.proof.siblings,
        )
      ).wait();
    }

    // --- accounting ------------------------------------------------------
    // In: (1.25 + 1.0 collateral) + 1.25 + (1.25 + 1.0 collateral) + (1.0 + 1.0 collateral) = 7.75
    const totalIn =
      (PRICE_1 + DEPOSIT_1 + PRICE_1) + // happy path: buyer payment + seller collateral
      (PRICE_1 + DEPOSIT_1) + // timeout refund
      (PRICE_1 + DEPOSIT_1 + PRICE_1) + // mutual slash
      (PRICE_1 + PRICE_1); // digital fraud: price + collateral
    expect(totalIn).to.equal(ethers.parseEther('7.75'));

    // Pending to the buyer: 0.25 (deposit) + 1.25 (refund) + 0 (mutual slash
    // refunds nothing) + 2.0 (fraud bounty) = 3.5
    const pending = await vault.pendingWithdrawals(buyer.address);
    expect(pending).to.equal(ethers.parseEther('3.5'));

    // Burned by the mutual assured destruction path: price + deposit + collateral.
    const burned = (await ethers.provider.getBalance(burnAddress)) - burnBefore;
    expect(burned).to.equal(ethers.parseEther('2.25'));

    // Everything else sits in the vault as stealth balances.
    const vaultBalance = await ethers.provider.getBalance(vaultAddress);
    const stealthTotal = vaultBalance - pending;
    // Only the happy-path payout reached a stealth address: price + collateral.
    expect(stealthTotal).to.equal(ethers.parseEther('2.0'));

    // The core never keeps a wei.
    expect(await ethers.provider.getBalance(coreAddress)).to.equal(0n);

    // Conservation: every wei that came in is either pending, stealth, or burned.
    expect(pending + stealthTotal + burned).to.equal(totalIn);
  });
});
