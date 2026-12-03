import { Wallet, getBytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  CryptoError,
  deriveStealthAddress,
  encodeStealthWithdrawalRequest,
  generateStealthMetaAddress,
  recoverStealthWithdrawalSigner,
  scanAndRecoverStealthKey,
  scanWithStats,
  signStealthWithdrawalEIP712,
  stealthWithdrawalDomain,
  type StealthAnnouncement,
  type StealthWithdrawalPayload,
} from '../src';
import { SECP256K1_ORDER } from '../src/constants';

const P_SPEND = `0x${'11'.repeat(32)}`;
const P_VIEW = `0x${'22'.repeat(32)}`;
const OTHER_P_VIEW = `0x${'33'.repeat(32)}`;
const EPHEMERAL = `0x${'44'.repeat(32)}`;

const DOMAIN = stealthWithdrawalDomain(31337, `0x${'ab'.repeat(20)}`);

describe('stealth meta-address', () => {
  it('derives 33-byte compressed spending and viewing keys', () => {
    const meta = generateStealthMetaAddress(P_SPEND, P_VIEW);

    expect(getBytes(meta.spendingPubKey)).toHaveLength(33);
    expect(getBytes(meta.viewingPubKey)).toHaveLength(33);
    expect(['02', '03']).toContain(meta.spendingPubKey.slice(2, 4));
    expect(meta.spendingPubKey).not.toBe(meta.viewingPubKey);
  });

  it('rejects scalars outside [1, n-1]', () => {
    expect(() => generateStealthMetaAddress('0x00', P_VIEW)).toThrow(CryptoError);
    expect(() => generateStealthMetaAddress(`0x${SECP256K1_ORDER.toString(16)}`, P_VIEW)).toThrow(
      /must be in \[1, n-1\]/,
    );
  });
});

describe('stealth address derivation', () => {
  it('is deterministic given a fixed ephemeral key', () => {
    const meta = generateStealthMetaAddress(P_SPEND, P_VIEW);
    const a = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey, EPHEMERAL);
    const b = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey, EPHEMERAL);

    expect(a.stealthAddress).toBe(b.stealthAddress);
    expect(a.ephemeralPubKey).toBe(b.ephemeralPubKey);
    expect(a.viewTag).toBe(b.viewTag);
  });

  it('produces a fresh address per ephemeral key', () => {
    const meta = generateStealthMetaAddress(P_SPEND, P_VIEW);
    const addresses = new Set(
      Array.from({ length: 8 }, () =>
        deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey).stealthAddress,
      ),
    );
    expect(addresses.size).toBe(8);
  });

  it('exposes a 0..255 view tag matching the first byte of the shared hash', () => {
    const meta = generateStealthMetaAddress(P_SPEND, P_VIEW);
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey, EPHEMERAL);

    expect(derived.viewTag).toBeGreaterThanOrEqual(0);
    expect(derived.viewTag).toBeLessThanOrEqual(255);
    expect(derived.viewTag).toBe(getBytes(derived.sharedHash)[0]);
    expect(derived.viewTagHex).toBe(`0x${derived.viewTag.toString(16).padStart(2, '0')}`);
    expect(getBytes(derived.ephemeralPubKey)).toHaveLength(33);
  });
});

describe('seller-side scanning and key recovery', () => {
  const meta = generateStealthMetaAddress(P_SPEND, P_VIEW);

  function announcementFor(ephemeral: string): StealthAnnouncement {
    const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey, ephemeral);
    return {
      stealthAddress: derived.stealthAddress,
      ephemeralPubKey: derived.ephemeralPubKey,
      viewTag: derived.viewTag,
      caller: `0x${'99'.repeat(20)}`,
    };
  }

  it('recovers a private key that actually controls the stealth address', () => {
    const announcement = announcementFor(EPHEMERAL);
    const matches = scanAndRecoverStealthKey(P_SPEND, P_VIEW, [announcement]);

    expect(matches).toHaveLength(1);
    const recovered = matches[0];
    expect(recovered.stealthAddress).toBe(announcement.stealthAddress);

    // The recovered scalar must control the announced address.
    const wallet = new Wallet(recovered.stealthPrivateKey);
    expect(wallet.address).toBe(announcement.stealthAddress);
  });

  it('keeps the recovered scalar inside the group order', () => {
    const matches = scanAndRecoverStealthKey(P_SPEND, P_VIEW, [announcementFor(EPHEMERAL)]);
    const scalar = BigInt(matches[0].stealthPrivateKey);
    expect(scalar).toBeGreaterThan(0n);
    expect(scalar).toBeLessThan(SECP256K1_ORDER);
  });

  it('picks out its own payments from a mixed announcement feed', () => {
    const mine = [announcementFor(EPHEMERAL), announcementFor(`0x${'55'.repeat(32)}`)];

    const foreignMeta = generateStealthMetaAddress(`0x${'77'.repeat(32)}`, OTHER_P_VIEW);
    const foreign = deriveStealthAddress(
      foreignMeta.spendingPubKey,
      foreignMeta.viewingPubKey,
      `0x${'66'.repeat(32)}`,
    );

    const feed: StealthAnnouncement[] = [
      ...mine,
      {
        stealthAddress: foreign.stealthAddress,
        ephemeralPubKey: foreign.ephemeralPubKey,
        viewTag: foreign.viewTag,
      },
    ];

    const matches = scanAndRecoverStealthKey(P_SPEND, P_VIEW, feed);
    expect(matches).toHaveLength(2);
    expect(matches.map((m) => m.stealthAddress)).toEqual(mine.map((m) => m.stealthAddress));
  });

  it('finds nothing with the wrong viewing key', () => {
    const matches = scanAndRecoverStealthKey(P_SPEND, OTHER_P_VIEW, [announcementFor(EPHEMERAL)]);
    expect(matches).toHaveLength(0);
  });

  it('reports ViewTag telemetry', () => {
    const announcement = announcementFor(EPHEMERAL);
    // A decoy whose view tag is deliberately wrong must be filtered before EC math.
    const decoy: StealthAnnouncement = {
      ...announcement,
      viewTag: (announcement.viewTag + 1) % 256,
    };

    const { matches, stats } = scanWithStats(P_SPEND, P_VIEW, [announcement, decoy]);
    expect(stats.scanned).toBe(2);
    expect(stats.viewTagHits).toBe(1);
    expect(stats.skippedInvalid).toBe(0);
    expect(matches).toHaveLength(1);
  });

  it('skips malformed announcements instead of aborting the whole scan', () => {
    const announcement = announcementFor(EPHEMERAL);

    // Anyone can emit an Announcement; an off-curve ephemeral key or a garbage
    // address must be skipped, never allowed to crash the seller's scan loop.
    const offCurve: StealthAnnouncement = {
      stealthAddress: `0x${'12'.repeat(20)}`,
      ephemeralPubKey: `0x${'ff'.repeat(33)}`, // invalid SEC1 prefix / x >= p
      viewTag: 0,
    };
    const badAddress: StealthAnnouncement = {
      ...announcement,
      stealthAddress: '0xnot-an-address',
    };

    const { matches, stats } = scanWithStats(P_SPEND, P_VIEW, [
      offCurve,
      announcement,
      badAddress,
    ]);

    expect(matches).toHaveLength(1);
    expect(matches[0].stealthAddress).toBe(announcement.stealthAddress);
    expect(stats.scanned).toBe(3);
    expect(stats.skippedInvalid).toBe(2);
  });

  it('survives a feed made entirely of junk', () => {
    const junk: StealthAnnouncement[] = Array.from({ length: 5 }, (_, i) => ({
      stealthAddress: `0x${'00'.repeat(20)}`,
      ephemeralPubKey: `0x${(i + 1).toString(16).padStart(2, '0').repeat(33)}`,
      viewTag: i,
    }));

    const { matches, stats } = scanWithStats(P_SPEND, P_VIEW, junk);
    expect(matches).toHaveLength(0);
    expect(stats.scanned).toBe(5);
    expect(stats.skippedInvalid).toBeGreaterThan(0);
  });
});

describe('EIP-712 gasless withdrawal', () => {
  const meta = generateStealthMetaAddress(P_SPEND, P_VIEW);
  const derived = deriveStealthAddress(meta.spendingPubKey, meta.viewingPubKey, EPHEMERAL);
  const [recovered] = scanAndRecoverStealthKey(P_SPEND, P_VIEW, [
    {
      stealthAddress: derived.stealthAddress,
      ephemeralPubKey: derived.ephemeralPubKey,
      viewTag: derived.viewTag,
    },
  ]);

  const payload: StealthWithdrawalPayload = {
    stealthAddress: derived.stealthAddress,
    recipient: `0x${'cd'.repeat(20)}`,
    amount: 10n ** 18n,
    relayerFee: 10n ** 15n,
    nonce: 0n,
    deadline: 1796500000n,
  };

  it('signs with the stealth key and recovers the same signer', async () => {
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, DOMAIN, payload);

    expect(signature).toHaveLength(132); // 65-byte ECDSA signature
    expect(recoverStealthWithdrawalSigner(DOMAIN, payload, signature)).toBe(
      derived.stealthAddress,
    );
  });

  it('produces a different signer when the payload is tampered with', async () => {
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, DOMAIN, payload);

    const tamperedRecipient = { ...payload, recipient: `0x${'ee'.repeat(20)}` };
    expect(recoverStealthWithdrawalSigner(DOMAIN, tamperedRecipient, signature)).not.toBe(
      derived.stealthAddress,
    );

    const tamperedFee = { ...payload, relayerFee: 10n ** 17n };
    expect(recoverStealthWithdrawalSigner(DOMAIN, tamperedFee, signature)).not.toBe(
      derived.stealthAddress,
    );
  });

  it('binds the signature to the chain and verifying contract', async () => {
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, DOMAIN, payload);
    const otherChain = stealthWithdrawalDomain(11155111, `0x${'ab'.repeat(20)}`);

    expect(recoverStealthWithdrawalSigner(otherChain, payload, signature)).not.toBe(
      derived.stealthAddress,
    );
  });

  it('refuses to sign for an address the key does not control', async () => {
    const wrong = { ...payload, stealthAddress: `0x${'12'.repeat(20)}` };
    await expect(
      signStealthWithdrawalEIP712(recovered.stealthPrivateKey, DOMAIN, wrong),
    ).rejects.toThrow(/stealth key controls/);
  });

  it('serialises a relayer request payload', async () => {
    const signature = await signStealthWithdrawalEIP712(recovered.stealthPrivateKey, DOMAIN, payload);
    const request = encodeStealthWithdrawalRequest(payload, signature);

    expect(request.stealthAddress).toBe(derived.stealthAddress);
    expect(request.amount).toBe('1000000000000000000');
    expect(request.relayerFee).toBe('1000000000000000');
    expect(request.nonce).toBe('0');
    expect(request.deadline).toBe('1796500000');
    expect(request.signature).toBe(signature);
  });
});
