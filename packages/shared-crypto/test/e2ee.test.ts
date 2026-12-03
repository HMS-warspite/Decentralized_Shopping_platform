import { Wallet, getBytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  CryptoError,
  buildIdentityMessage,
  decryptJson,
  decryptShippingAddress,
  deriveIdentityKeys,
  encryptJson,
  encryptShippingAddress,
  envelopeDigest,
  requestIdentitySignature,
  type ShippingAddress,
} from '../src';
import { SECP256K1_ORDER } from '../src/constants';

const CHAIN_ID = 31337;
const wallet = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const otherWallet = new Wallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');

async function keysFor(signer: Wallet) {
  const { signature, message } = await requestIdentitySignature(signer, CHAIN_ID);
  const address = await signer.getAddress();
  return { keys: deriveIdentityKeys(signature, CHAIN_ID, address), signature, message, address };
}

describe('identity key derivation', () => {
  it('builds the exact EIP-191 domain-separated message', () => {
    const message = buildIdentityMessage(CHAIN_ID, '0x000000000000000000000000000000000000dEaD');
    expect(message).toBe(
      'ShadowBazaar Identity Key Derivation v1\nChainId: 31337\nAddress: 0x000000000000000000000000000000000000dEaD',
    );
  });

  it('normalises address casing before hashing', () => {
    const checksummed = wallet.address;
    expect(buildIdentityMessage(CHAIN_ID, checksummed.toLowerCase())).toBe(
      buildIdentityMessage(CHAIN_ID, checksummed),
    );
    expect(buildIdentityMessage(CHAIN_ID, checksummed.toUpperCase().replace('0X', '0x'))).toBe(
      buildIdentityMessage(CHAIN_ID, checksummed),
    );
    expect(() => buildIdentityMessage(CHAIN_ID, '0x1234')).toThrow();
  });

  it('derives identical keys regardless of the address casing passed in', async () => {
    const { signature } = await requestIdentitySignature(wallet, CHAIN_ID);
    const address = await wallet.getAddress();

    const fromChecksummed = deriveIdentityKeys(signature, CHAIN_ID, address);
    const fromLowercase = deriveIdentityKeys(signature, CHAIN_ID, address.toLowerCase());
    const fromUppercase = deriveIdentityKeys(
      signature,
      CHAIN_ID,
      address.toUpperCase().replace('0X', '0x'),
    );

    // A casing mismatch must never fork the key set, or the seller silently
    // loses the ability to scan payments addressed to the other variant.
    expect(fromLowercase).toEqual(fromChecksummed);
    expect(fromUppercase).toEqual(fromChecksummed);
  });

  it('is deterministic for the same signature', async () => {
    const first = await keysFor(wallet);
    const second = await keysFor(wallet);

    expect(second.keys).toEqual(first.keys);
    expect(first.message).toBe(second.message);
  });

  it('derives three independent keys of the correct shape', async () => {
    const { keys } = await keysFor(wallet);

    expect(getBytes(keys.skEnc)).toHaveLength(32);
    expect(getBytes(keys.encryptionPubKey)).toHaveLength(32);
    expect(getBytes(keys.pSpend)).toHaveLength(32);
    expect(getBytes(keys.pView)).toHaveLength(32);
    expect(getBytes(keys.spendingPubKey)).toHaveLength(33);
    expect(getBytes(keys.viewingPubKey)).toHaveLength(33);
    // 33-byte compressed secp256k1 keys start with 0x02 or 0x03
    expect(['02', '03']).toContain(keys.spendingPubKey.slice(2, 4));
  });

  it('keeps stealth scalars inside the secp256k1 group order', async () => {
    const { keys } = await keysFor(wallet);

    const pSpend = BigInt(keys.pSpend);
    const pView = BigInt(keys.pView);
    expect(pSpend).toBeGreaterThan(0n);
    expect(pSpend).toBeLessThan(SECP256K1_ORDER);
    expect(pView).toBeGreaterThan(0n);
    expect(pView).toBeLessThan(SECP256K1_ORDER);
    expect(pSpend).not.toBe(pView);
  });

  it('produces different keys for different wallets', async () => {
    const a = await keysFor(wallet);
    const b = await keysFor(otherWallet);
    expect(a.keys.skEnc).not.toBe(b.keys.skEnc);
    expect(a.keys.pSpend).not.toBe(b.keys.pSpend);
  });

  it('rejects a signature that is not 65 bytes', () => {
    expect(() => deriveIdentityKeys('0xdeadbeef', CHAIN_ID, wallet.address)).toThrow(CryptoError);
    expect(() => deriveIdentityKeys('0xdeadbeef', CHAIN_ID, wallet.address)).toThrow(/65-byte/);
  });
});

describe('ECIES-X25519-AES256GCM envelopes', () => {
  const shipping: ShippingAddress = {
    name: 'Alice Zhang',
    phone: '+86 138 0000 0000',
    address: 'Room 1203, Building 7, 1000 Longteng Ave, Hangzhou',
    notes: 'Leave at the door, no signature required',
  };

  it('round-trips a shipping address', async () => {
    const { keys } = await keysFor(wallet);
    const envelope = await encryptShippingAddress(shipping, keys.encryptionPubKey);
    const decrypted = await decryptShippingAddress(envelope, keys.skEnc);

    expect(decrypted).toEqual(shipping);
  });

  it('emits a well-formed version 1 envelope', async () => {
    const { keys } = await keysFor(wallet);
    const envelope = await encryptShippingAddress(shipping, keys.encryptionPubKey);

    expect(envelope.version).toBe(1);
    expect(getBytes(envelope.epk)).toHaveLength(32);
    expect(getBytes(envelope.iv)).toHaveLength(12);
    // plaintext length + 16-byte GCM tag
    const plaintextLength = new TextEncoder().encode(JSON.stringify(shipping)).length;
    expect(getBytes(envelope.ct)).toHaveLength(plaintextLength + 16);
  });

  it('uses a fresh ephemeral key and IV per call', async () => {
    const { keys } = await keysFor(wallet);
    const first = await encryptShippingAddress(shipping, keys.encryptionPubKey);
    const second = await encryptShippingAddress(shipping, keys.encryptionPubKey);

    expect(first.epk).not.toBe(second.epk);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ct).not.toBe(second.ct);
  });

  it('fails to decrypt with the wrong private key', async () => {
    const { keys } = await keysFor(wallet);
    const other = await keysFor(otherWallet);
    const envelope = await encryptShippingAddress(shipping, keys.encryptionPubKey);

    await expect(decryptShippingAddress(envelope, other.keys.skEnc)).rejects.toThrow(
      /authentication failed/i,
    );
  });

  it('detects a tampered ciphertext (GCM auth tag)', async () => {
    const { keys } = await keysFor(wallet);
    const envelope = await encryptShippingAddress(shipping, keys.encryptionPubKey);

    const bytes = getBytes(envelope.ct);
    bytes[bytes.length - 1] ^= 0xff;
    const tampered = { ...envelope, ct: `0x${Buffer.from(bytes).toString('hex')}` };

    await expect(decryptShippingAddress(tampered, keys.skEnc)).rejects.toThrow(
      /authentication failed/i,
    );
  });

  it('supports arbitrary JSON payloads and a custom context', async () => {
    const { keys } = await keysFor(wallet);
    const payload = { orderId: 42, tracking: 'SF1234567890', carrier: 'SF Express' };

    const envelope = await encryptJson(payload, keys.encryptionPubKey, 'logistics');
    const decrypted = await decryptJson<typeof payload>(envelope, keys.skEnc, 'logistics');
    expect(decrypted).toEqual(payload);

    // A different context must not decrypt (HKDF info separation).
    await expect(decryptJson(envelope, keys.skEnc, 'shipping')).rejects.toThrow(
      /authentication failed/i,
    );
  });

  it('produces a stable digest for identical envelopes', async () => {
    const { keys } = await keysFor(wallet);
    const envelope = await encryptShippingAddress(shipping, keys.encryptionPubKey);

    expect(envelopeDigest(envelope)).toBe(envelopeDigest({ ...envelope }));
    expect(envelopeDigest(envelope)).toHaveLength(66);
  });

  it('rejects an invalid recipient public key', async () => {
    await expect(encryptShippingAddress(shipping, '0x1234')).rejects.toThrow(/32 bytes/);
  });
});
