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
    ).to.be.revertedWithCustomError(vault, 'InvalidPublicKey');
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
    ).to.be.revertedWithCustomError(vault, 'Expired');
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
