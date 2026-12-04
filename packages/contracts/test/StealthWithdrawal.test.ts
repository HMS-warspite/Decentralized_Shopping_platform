import { expect } from 'chai';
import { ethers } from 'hardhat';
import {
  buildIdentityMessage,
  deriveIdentityKeys,
  deriveStealthAddress,
  generateStealthMetaAddress,
  recoverStealthWithdrawalSigner,
  scanAndRecoverStealthKey,
  scanWithStats,
  signStealthWithdrawalEIP712,
  stealthWithdrawalDomain,
  type StealthAnnouncement,
} from '@shadow-bazaar/shared-crypto';
import { deployProtocol, now, randomFieldElement } from './helpers/protocol';

/**
 * Innovation 4 — EIP-5564 stealth settlement and gasless EIP-712 withdrawal.
 *
 * The full loop is exercised: the seller registers a meta-address, the buyer
 * derives a one-time payout address, the vault credits it and broadcasts an
 * `Announcement`, the seller recovers the private key by scanning, and a
 * relayer submits the signed withdrawal so the stealth address never needs ETH.
 */

const PRICE = ethers.parseEther('1');
const CHAIN_ID = 31337;
const RELAYER_FEE = ethers.parseEther('0.001');

describe('StealthWithdrawal — EIP-5564 + EIP-712 gasless withdrawal', () => {
  let ctx: Awaited<ReturnType<typeof deployProtocol>>;
  let sellerKeys: ReturnType<typeof deriveIdentityKeys>;
  let meta: ReturnType<typeof generateStealthMetaAddress>;

  before(async () => {
    ctx = await deployProtocol();

    const { seller } = ctx;
    const message = buildIdentityMessage(CHAIN_ID, seller.address);
    const signature = await seller.signMessage(message);
    sellerKeys = deriveIdentityKeys(signature, CHAIN_ID, seller.address);
    meta = generateStealthMetaAddress(sellerKeys.pSpend, sellerKeys.pView);
  });

  it('registers the three identity public keys', async () => {
    const { vault, seller } = ctx;

    await (
      await vault
        .connect(seller)
        .registerIdentity(sellerKeys.encryptionPubKey, meta.spendingPubKey, meta.viewingPubKey)
    ).wait();

    const identity = await vault.getIdentity(seller.address);
    expect(identity.registered).to.equal(true);
    expect(identity.encryptionPubKey).to.equal(sellerKeys.encryptionPubKey);
    expect(identity.spendingPubKey).to.equal(meta.spendingPubKey);
    expect(identity.viewingPubKey).to.equal(meta.viewingPubKey);
    expect(await vault.isRegistered(seller.address)).to.equal(true);
  });

  it('rejects a duplicate registration and malformed keys', async () => {
    const { vault, seller, attacker } = ctx;

    await expect(
      vault
        .connect(seller)
        .registerIdentity(sellerKeys.encryptionPubKey, meta.spendingPubKey, meta.viewingPubKey),
    ).to.be.revertedWithCustomError(vault, 'AlreadyRegistered');

    await expect(
      vault.connect(attacker).registerIdentity(sellerKeys.encryptionPubKey, '0x02', '0x03'),
    ).to.be.revertedWithCustomError(vault, 'InvalidPublicKeyLength');
  });

  /**
   * Runs a physical order end-to-end so the vault credits a stealth address and
   * emits the announcement the seller will scan.
   */
  async function settleStealthOrder() {
    const { core, seller, buyer } = ctx;

    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey);

    const productId = await core.nextProductId();
    await (await core.connect(seller).listPhysicalProduct(PRICE, 10, 'ipfs://stealth')).wait();

    const orderId = await core.nextOrderId();
    await (
      await core.connect(buyer).createPhysicalOrder(
        productId,
        derived.stealthAddress,
        derived.ephemeralPubKey,
        derived.viewTag,
        randomFieldElement(),
        'ipfs://shipping',
        { value: PRICE + PRICE / 4n },
      )
    ).wait();

    await (
      await core.connect(seller).acceptPhysicalOrder(orderId, {
        value: await core.previewCollateral(seller.address, PRICE),
      })
    ).wait();
    await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
    await (await core.connect(buyer).confirmDelivery(orderId)).wait();

    return { derived, orderId };
  }

  it('credits the stealth address and announces the payment', async () => {
    const { vault } = ctx;
    const { derived } = await settleStealthOrder();

    const balance = await vault.stealthBalances(derived.stealthAddress);
    expect(balance).to.be.greaterThan(0);

    const logs = await vault.queryFilter(vault.filters.Announcement(), 0, 'latest');
    expect(logs.length).to.be.greaterThan(0);

    const last = logs[logs.length - 1] as any;
    expect(last.args.stealthAddress).to.equal(derived.stealthAddress);
    expect(last.args.schemeId).to.equal(1n);
    expect(last.args.ephemeralPubKey).to.equal(derived.ephemeralPubKey);
    // metadata is abi.encodePacked(viewTag)
    expect(BigInt(last.args.metadata)).to.equal(BigInt(derived.viewTag));
  });

  it('recovers the stealth key by scanning announcements', async () => {
    const { vault } = ctx;
    const logs = await vault.queryFilter(vault.filters.Announcement(), 0, 'latest');

    const announcements: StealthAnnouncement[] = logs.map((log: any) => ({
      stealthAddress: log.args.stealthAddress,
      ephemeralPubKey: log.args.ephemeralPubKey,
      viewTag: Number(BigInt(log.args.metadata)),
    }));

    const { matches, stats } = scanWithStats(sellerKeys.pSpend, sellerKeys.pView, announcements);
    expect(matches.length).to.be.greaterThan(0);
    expect(stats.scanned).to.equal(announcements.length);

    for (const match of matches) {
      // The recovered scalar must actually control the announced address.
      expect(new ethers.Wallet(match.stealthPrivateKey).address).to.equal(match.stealthAddress);
    }
  });

  it('withdraws gaslessly to a cold wallet through a relayer', async () => {
    const { vault, relayer } = ctx;
    const { derived } = await settleStealthOrder();

    const announcements = await vault.queryFilter(vault.filters.Announcement(), 0, 'latest');
    const feed: StealthAnnouncement[] = announcements.map((log: any) => ({
      stealthAddress: log.args.stealthAddress,
      ephemeralPubKey: log.args.ephemeralPubKey,
      viewTag: Number(BigInt(log.args.metadata)),
    }));

    const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, feed).find(
      (m) => m.stealthAddress === derived.stealthAddress,
    );
    expect(recovered, 'seller must recover its own payment').to.not.equal(undefined);

    const balance = await vault.stealthBalances(derived.stealthAddress);
    const coldWallet = ethers.Wallet.createRandom().address;
    const domain = stealthWithdrawalDomain(CHAIN_ID, await vault.getAddress());

    const payload = {
      stealthAddress: derived.stealthAddress,
      recipient: coldWallet,
      amount: balance,
      relayerFee: RELAYER_FEE,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };

    const signature = await signStealthWithdrawalEIP712(
      recovered!.stealthPrivateKey,
      domain,
      payload,
    );

    // The signature recovers to the stealth address, never to the seller wallet.
    expect(recoverStealthWithdrawalSigner(domain, payload, signature)).to.equal(
      derived.stealthAddress,
    );

    const before = await ethers.provider.getBalance(coldWallet);

    await (await vault.connect(relayer).withdrawWithSignature(payload, signature)).wait();

    expect(await ethers.provider.getBalance(coldWallet)).to.equal(before + balance - RELAYER_FEE);
    expect(await vault.stealthBalances(derived.stealthAddress)).to.equal(0n);
    expect(await vault.withdrawalNonces(derived.stealthAddress)).to.equal(1n);

    // The stealth address itself never needed ETH: it still holds nothing.
    expect(await ethers.provider.getBalance(derived.stealthAddress)).to.equal(0n);
  });

  it('blocks a replayed signature via the nonce', async () => {
    const { vault, relayer } = ctx;
    const { derived } = await settleStealthOrder();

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
      recipient: ethers.Wallet.createRandom().address,
      amount: balance,
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, payload);

    await (await vault.connect(relayer).withdrawWithSignature(payload, signature)).wait();

    await expect(
      vault.connect(relayer).withdrawWithSignature(payload, signature),
    ).to.be.revertedWithCustomError(vault, 'InvalidNonce');
  });

  it('rejects a signature whose payload was tampered with', async () => {
    const { vault, relayer } = ctx;
    const { derived } = await settleStealthOrder();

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
      recipient: ethers.Wallet.createRandom().address,
      amount: balance,
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, payload);

    // Swap the recipient: the digest changes, so recovery no longer yields the
    // stealth address and the vault must reject it.
    const tampered = { ...payload, recipient: ethers.Wallet.createRandom().address };
    await expect(
      vault.connect(relayer).withdrawWithSignature(tampered, signature),
    ).to.be.revertedWithCustomError(vault, 'InvalidSignature');

    // Same for the fee.
    const tamperedFee = { ...payload, relayerFee: RELAYER_FEE };
    await expect(
      vault.connect(relayer).withdrawWithSignature(tamperedFee, signature),
    ).to.be.revertedWithCustomError(vault, 'InvalidSignature');
  });

  it('rejects an expired authorisation', async () => {
    const { vault, relayer } = ctx;
    const { derived } = await settleStealthOrder();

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
      recipient: ethers.Wallet.createRandom().address,
      amount: balance,
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) - 1),
    };
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, payload);

    await expect(
      vault.connect(relayer).withdrawWithSignature(payload, signature),
    ).to.be.revertedWithCustomError(vault, 'SignatureExpired');
  });

  it('supports a direct withdraw when the stealth key holds gas', async () => {
    const { vault } = ctx;
    const { derived } = await settleStealthOrder();

    const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [
      {
        stealthAddress: derived.stealthAddress,
        ephemeralPubKey: derived.ephemeralPubKey,
        viewTag: derived.viewTag,
      },
    ])[0];

    const stealthWallet = new ethers.Wallet(recovered.stealthPrivateKey, ethers.provider);
    await ethers.provider.send('hardhat_setBalance', [
      stealthWallet.address,
      ethers.toBeHex(ethers.parseEther('1')),
    ]);

    const balance = await vault.stealthBalances(derived.stealthAddress);
    await (await vault.connect(stealthWallet).withdraw()).wait();

    expect(await vault.stealthBalances(derived.stealthAddress)).to.equal(0n);
    expect(balance).to.be.greaterThan(0);
  });

  it('refuses to sign for an address the key does not control', async () => {
    const domain = stealthWithdrawalDomain(CHAIN_ID, await ctx.vault.getAddress());
    const randomKey = ethers.hexlify(ethers.randomBytes(32));

    let message = '';
    try {
      await signStealthWithdrawalEIP712(randomKey, domain, {
        stealthAddress: ethers.Wallet.createRandom().address,
        recipient: ethers.Wallet.createRandom().address,
        amount: 1n,
        relayerFee: 0n,
        nonce: 0n,
        deadline: BigInt((await now()) + 3600),
      });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).to.match(/stealth key controls/);
  });
});

/**
 * Additional stealth cases required by the acceptance specification:
 * multi-payment scanning, split withdrawals, fee/amount bounds, zero-fee
 * sponsorship and cross-domain signature isolation.
 */
describe('StealthWithdrawal — scanning, split withdrawals and bounds', () => {
  let ctx: Awaited<ReturnType<typeof deployProtocol>>;
  let sellerKeys: ReturnType<typeof deriveIdentityKeys>;
  let meta: ReturnType<typeof generateStealthMetaAddress>;

  before(async () => {
    ctx = await deployProtocol();
    const { seller } = ctx;
    const signature = await seller.signMessage(buildIdentityMessage(CHAIN_ID, seller.address));
    sellerKeys = deriveIdentityKeys(signature, CHAIN_ID, seller.address);
    meta = generateStealthMetaAddress(sellerKeys.pSpend, sellerKeys.pView);
    await (
      await ctx.vault
        .connect(seller)
        .registerIdentity(sellerKeys.encryptionPubKey, meta.spendingPubKey, meta.viewingPubKey)
    ).wait();
    await (await ctx.core.connect(seller).listPhysicalProduct(PRICE, 100, 'ipfs://stealth')).wait();
  });

  /** Settles one physical order paying into `stealthAddress`. */
  async function settleTo(
    stealthAddress: string,
    ephemeralPubKey: string,
    viewTag: number,
    price = PRICE,
  ): Promise<void> {
    const { core, seller, buyer } = ctx;
    const orderId = await core.nextOrderId();
    await (
      await core.connect(buyer).createPhysicalOrder(
        1,
        stealthAddress,
        ephemeralPubKey,
        viewTag,
        randomFieldElement(),
        'ipfs://s',
        { value: price + price / 4n },
      )
    ).wait();
    await (
      await core.connect(seller).acceptPhysicalOrder(orderId, {
        value: await core.previewCollateral(seller.address, price),
      })
    ).wait();
    await (await core.connect(seller).markShipped(orderId, 'ipfs://p')).wait();
    await (await core.connect(buyer).confirmDelivery(orderId)).wait();
  }

  async function announcements(): Promise<StealthAnnouncement[]> {
    const logs = await ctx.vault.queryFilter(ctx.vault.filters.Announcement(), 0, 'latest');
    return logs.map((log: any) => ({
      stealthAddress: log.args.stealthAddress,
      ephemeralPubKey: log.args.ephemeralPubKey,
      viewTag: Number(BigInt(log.args.metadata)),
    }));
  }

  it('TC-ST-03: finds its own 3 payments among 20 announcements', async () => {
    const mine = [
      deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey),
      deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey),
      deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey),
    ];

    for (const d of mine) await settleTo(d.stealthAddress, d.ephemeralPubKey, d.viewTag);

    // 17 unrelated payments from other sellers' meta-addresses.
    for (let i = 0; i < 17; i++) {
      const otherMeta = generateStealthMetaAddress(
        `0x${(i + 10).toString(16).padStart(2, '0').repeat(32)}`,
        `0x${(i + 40).toString(16).padStart(2, '0').repeat(32)}`,
      );
      const d = deriveStealthAddress(otherMeta.spendingPubKey, otherMeta.viewingPubKey);
      await settleTo(d.stealthAddress, d.ephemeralPubKey, d.viewTag);
    }

    const feed = await announcements();
    expect(feed.length).to.equal(20);

    const { matches, stats } = scanWithStats(sellerKeys.pSpend, sellerKeys.pView, feed);
    expect(stats.scanned).to.equal(20);
    expect(matches.length).to.equal(3);
    expect(stats.viewTagHits).to.be.lessThan(20);

    const found = matches.map((m) => m.stealthAddress).sort();
    expect(found).to.deep.equal(mine.map((d) => d.stealthAddress).sort());

    // Every recovered key must control its address.
    for (const match of matches) {
      expect(new ethers.Wallet(match.stealthPrivateKey).address).to.equal(match.stealthAddress);
    }
  });

  it('TC-ST-04: split withdrawals advance the nonce and block replays', async () => {
    const { vault, relayer } = ctx;
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey);
    await settleTo(derived.stealthAddress, derived.ephemeralPubKey, derived.viewTag);

    const balance = await vault.stealthBalances(derived.stealthAddress);
    const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [
      {
        stealthAddress: derived.stealthAddress,
        ephemeralPubKey: derived.ephemeralPubKey,
        viewTag: derived.viewTag,
      },
    ])[0];
    const domain = stealthWithdrawalDomain(CHAIN_ID, await vault.getAddress());

    const first = {
      stealthAddress: derived.stealthAddress,
      recipient: ethers.Wallet.createRandom().address,
      amount: (balance * 2n) / 5n, // 40%
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };
    const firstSig = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, first);
    await (await vault.connect(relayer).withdrawWithSignature(first, firstSig)).wait();

    // Same nonce cannot be reused.
    await expect(
      vault.connect(relayer).withdrawWithSignature(first, firstSig),
    ).to.be.revertedWithCustomError(vault, 'InvalidNonce');

    const second = {
      ...first,
      recipient: ethers.Wallet.createRandom().address,
      amount: balance - first.amount,
      nonce: 1n,
    };
    const secondSig = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, second);
    await (await vault.connect(relayer).withdrawWithSignature(second, secondSig)).wait();

    expect(await vault.stealthBalances(derived.stealthAddress)).to.equal(0n);
    expect(await vault.withdrawalNonces(derived.stealthAddress)).to.equal(2n);
  });

  it('TC-ST-07: enforces fee, amount and address bounds', async () => {
    const { vault, relayer } = ctx;
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey);
    await settleTo(derived.stealthAddress, derived.ephemeralPubKey, derived.viewTag);

    const balance = await vault.stealthBalances(derived.stealthAddress);
    const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [
      {
        stealthAddress: derived.stealthAddress,
        ephemeralPubKey: derived.ephemeralPubKey,
        viewTag: derived.viewTag,
      },
    ])[0];
    const domain = stealthWithdrawalDomain(CHAIN_ID, await vault.getAddress());

    const base = {
      stealthAddress: derived.stealthAddress,
      recipient: ethers.Wallet.createRandom().address,
      amount: balance,
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };

    const cases: Array<[any, string]> = [
      [{ ...base, relayerFee: balance + 1n }, 'FeeExceedsAmount'],
      [{ ...base, amount: 0n }, 'ZeroAmount'],
      [{ ...base, amount: balance + 1n }, 'InsufficientBalance'],
      [{ ...base, recipient: ethers.ZeroAddress }, 'ZeroAddress'],
    ];

    for (const [payload, errorName] of cases) {
      const signature = await signStealthWithdrawalEIP712(
        recovered.stealthPrivateKey,
        domain,
        payload,
      );
      await expect(vault.connect(relayer).withdrawWithSignature(payload, signature))
        .to.be.revertedWithCustomError(vault, errorName);
    }
  });

  it('TC-ST-08: a zero-fee sponsored withdrawal pays the recipient in full', async () => {
    const { vault, relayer } = ctx;
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey);
    await settleTo(derived.stealthAddress, derived.ephemeralPubKey, derived.viewTag);

    const balance = await vault.stealthBalances(derived.stealthAddress);
    const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [
      {
        stealthAddress: derived.stealthAddress,
        ephemeralPubKey: derived.ephemeralPubKey,
        viewTag: derived.viewTag,
      },
    ])[0];
    const domain = stealthWithdrawalDomain(CHAIN_ID, await vault.getAddress());
    const cold = ethers.Wallet.createRandom().address;

    const payload = {
      stealthAddress: derived.stealthAddress,
      recipient: cold,
      amount: balance,
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, domain, payload);

    const before = await ethers.provider.getBalance(cold);
    await (await vault.connect(relayer).withdrawWithSignature(payload, signature)).wait();
    expect(await ethers.provider.getBalance(cold)).to.equal(before + balance);
  });

  it('TC-ST-09: rejects signatures from a foreign domain', async () => {
    const { vault, relayer } = ctx;
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey);
    await settleTo(derived.stealthAddress, derived.ephemeralPubKey, derived.viewTag);

    const balance = await vault.stealthBalances(derived.stealthAddress);
    const recovered = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [
      {
        stealthAddress: derived.stealthAddress,
        ephemeralPubKey: derived.ephemeralPubKey,
        viewTag: derived.viewTag,
      },
    ])[0];

    const payload = {
      stealthAddress: derived.stealthAddress,
      recipient: ethers.Wallet.createRandom().address,
      amount: balance,
      relayerFee: 0n,
      nonce: 0n,
      deadline: BigInt((await now()) + 3600),
    };

    const wrongChain = stealthWithdrawalDomain(11155111, await vault.getAddress());
    const chainSig = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, wrongChain, payload);
    await expect(
      vault.connect(relayer).withdrawWithSignature(payload, chainSig),
    ).to.be.revertedWithCustomError(vault, 'InvalidSignature');

    const wrongContract = stealthWithdrawalDomain(CHAIN_ID, ethers.Wallet.createRandom().address);
    const contractSig = await signStealthWithdrawalEIP712(
      recovered.stealthPrivateKey,
      wrongContract,
      payload,
    );
    await expect(
      vault.connect(relayer).withdrawWithSignature(payload, contractSig),
    ).to.be.revertedWithCustomError(vault, 'InvalidSignature');
  });
});
