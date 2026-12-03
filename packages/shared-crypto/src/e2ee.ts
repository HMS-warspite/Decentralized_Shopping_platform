import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { x25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { Signer, concat, getAddress, hexlify, keccak256, toUtf8Bytes } from 'ethers';
import {
  IDENTITY_DERIVATION_DOMAIN,
  SECP256K1_ORDER,
} from './constants';
import { CryptoError } from './errors';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from './utils';

/**
 * Deterministic identity keys derived from a single wallet signature (EIP-191).
 *
 * One signature yields three mutually independent secrets:
 *   - `skEnc`  : X25519 key for E2EE (shipping addresses, logistics receipts)
 *   - `pSpend` : secp256k1 stealth spending key (EIP-5564)
 *   - `pView`  : secp256k1 stealth viewing key  (EIP-5564)
 *
 * Nothing here touches the wallet's own private key: the signature is only used
 * as HKDF input material, so a leaked `skEnc` cannot spend wallet funds.
 */
export interface IdentityKeys {
  /** Exact message that was signed — required to re-derive the same keys. */
  message: string;
  /** 32-byte X25519 secret key (hex). */
  skEnc: string;
  /** 32-byte X25519 public key (hex) — registered on-chain as `encryptionPubKey`. */
  encryptionPubKey: string;
  /** secp256k1 spending scalar (hex, 32 bytes). */
  pSpend: string;
  /** secp256k1 viewing scalar (hex, 32 bytes). */
  pView: string;
  /** 33-byte compressed spending public key (hex). */
  spendingPubKey: string;
  /** 33-byte compressed viewing public key (hex). */
  viewingPubKey: string;
}

/** ECIES-X25519-AES256GCM envelope, uploaded to IPFS as JSON. */
export interface EncryptedEnvelope {
  version: 1;
  /** Ephemeral X25519 public key (32-byte hex). */
  epk: string;
  /** 12-byte AES-GCM nonce (hex). */
  iv: string;
  /** ciphertext || 16-byte auth tag (hex). */
  ct: string;
}

export interface ShippingAddress {
  name: string;
  phone: string;
  address: string;
  notes?: string;
}

const DEFAULT_CONTEXT = 'shipping';

/**
 * Build the exact EIP-191 message a user signs to derive their identity keys.
 *
 * The address is normalised to its EIP-55 checksummed form first: otherwise a
 * caller passing a lowercase address would sign (and HKDF-salt against) a
 * different string and silently derive a SECOND, unusable key set — the seller
 * would then never be able to scan their own payments.
 */
export function buildIdentityMessage(chainId: number | bigint | string, address: string): string {
  return `${IDENTITY_DERIVATION_DOMAIN}\nChainId: ${chainId}\nAddress: ${getAddress(address)}`;
}

/** Ask an ethers signer for the deterministic identity signature. */
export async function requestIdentitySignature(
  signer: Signer,
  chainId: number | bigint | string,
): Promise<{ message: string; signature: string }> {
  const address = await signer.getAddress();
  const message = buildIdentityMessage(chainId, address);
  const signature = await signer.signMessage(message);
  return { message, signature };
}

function deriveScalar(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
  modulus: bigint,
): bigint {
  for (let counter = 0; counter < 32; counter += 1) {
    const label = counter === 0 ? info : `${info}#${counter}`;
    const digest = hkdf(sha256, ikm, salt, utf8ToBytes(label), 32);
    const scalar = BigInt(bytesToHex(digest)) % modulus;
    if (scalar !== 0n) return scalar;
  }
  throw new CryptoError('INVALID_KEY', `HKDF failed to produce a non-zero scalar for ${info}`);
}

/**
 * Derive the full identity key set from a 65-byte EIP-191 signature.
 * Deterministic: the same signature always yields the same keys.
 */
export function deriveIdentityKeys(
  signature: string,
  chainId: number | bigint | string,
  address: string,
): IdentityKeys {
  const ikm = hexToBytes(signature);
  if (ikm.length !== 65) {
    throw new CryptoError(
      'INVALID_SIGNATURE',
      `expected a 65-byte signature, received ${ikm.length} bytes`,
    );
  }

  const message = buildIdentityMessage(chainId, address);
  // Salt binds the derivation to (domain, chainId, address) so a signature
  // harvested on another chain or for another address cannot be replayed.
  const salt = hexToBytes(keccak256(toUtf8Bytes(message)));

  const skEnc = hkdf(sha256, ikm, salt, utf8ToBytes('shadowbazaar/v1/e2ee/sk-enc'), 32);
  const pSpend = deriveScalar(ikm, salt, 'shadowbazaar/v1/stealth/p-spend', SECP256K1_ORDER);
  const pView = deriveScalar(ikm, salt, 'shadowbazaar/v1/stealth/p-view', SECP256K1_ORDER);

  const pSpendHex = hexlify(toFixed32(pSpend));
  const pViewHex = hexlify(toFixed32(pView));

  return {
    message,
    skEnc: hexlify(skEnc),
    encryptionPubKey: hexlify(x25519.getPublicKey(skEnc)),
    pSpend: pSpendHex,
    pView: pViewHex,
    spendingPubKey: hexlify(secp256k1.getPublicKey(toFixed32(pSpend), true)),
    viewingPubKey: hexlify(secp256k1.getPublicKey(toFixed32(pView), true)),
  };
}

function toFixed32(value: bigint): Uint8Array {
  const hex = value.toString(16).padStart(64, '0');
  return hexToBytes(`0x${hex}`);
}

interface WebCryptoLike {
  getRandomValues<T extends Uint8Array>(array: T): T;
  subtle: {
    importKey(
      format: 'raw',
      keyData: Uint8Array,
      algorithm: { name: string },
      extractable: boolean,
      keyUsages: string[],
    ): Promise<unknown>;
    encrypt(
      algorithm: { name: string; iv: Uint8Array },
      key: unknown,
      data: Uint8Array,
    ): Promise<ArrayBuffer>;
    decrypt(
      algorithm: { name: string; iv: Uint8Array },
      key: unknown,
      data: Uint8Array,
    ): Promise<ArrayBuffer>;
  };
}

function getWebCrypto(): WebCryptoLike {
  const candidate = (globalThis as { crypto?: unknown }).crypto;
  if (!candidate) {
    throw new CryptoError('NO_WEBCRYPTO', 'WebCrypto is unavailable in this runtime');
  }
  return candidate as WebCryptoLike;
}

/** HKDF-SHA256 over the X25519 shared secret, salted with the ephemeral public key. */
function deriveSharedKey(sharedSecret: Uint8Array, epk: Uint8Array, context: string): Uint8Array {
  return hkdf(
    sha256,
    sharedSecret,
    epk,
    utf8ToBytes(`shadowbazaar/v1/e2ee/${context}`),
    32,
  );
}

async function importAesKey(rawKey: Uint8Array): Promise<unknown> {
  const webcrypto = getWebCrypto();
  return webcrypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Encrypt any JSON-serialisable payload to a recipient's X25519 public key.
 * A fresh ephemeral key pair is generated per call, so identical plaintexts
 * always produce different envelopes.
 */
export async function encryptJson(
  payload: unknown,
  recipientPubKey: string,
  context: string = DEFAULT_CONTEXT,
): Promise<EncryptedEnvelope> {
  const recipient = hexToBytes(recipientPubKey);
  if (recipient.length !== 32) {
    throw new CryptoError('INVALID_KEY', 'recipient X25519 public key must be 32 bytes');
  }

  const ephemeralSecret = x25519.utils.randomPrivateKey();
  const epk = x25519.getPublicKey(ephemeralSecret);
  const shared = x25519.getSharedSecret(ephemeralSecret, recipient);
  const keyBytes = deriveSharedKey(shared, epk, context);

  const iv = randomBytes(12);
  const plaintext = utf8ToBytes(JSON.stringify(payload));
  const webcrypto = getWebCrypto();
  const key = await importAesKey(keyBytes);
  const cipherBuffer = await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext,
  );

  return {
    version: 1,
    epk: hexlify(epk),
    iv: hexlify(iv),
    ct: hexlify(new Uint8Array(cipherBuffer)),
  };
}

/** Decrypt an envelope with the owner's X25519 secret key. */
export async function decryptJson<T = unknown>(
  envelope: EncryptedEnvelope,
  skEnc: string,
  context: string = DEFAULT_CONTEXT,
): Promise<T> {
  if (envelope.version !== 1) {
    throw new CryptoError('INVALID_ENVELOPE', `unsupported envelope version ${envelope.version}`);
  }

  const secret = hexToBytes(skEnc);
  const epk = hexToBytes(envelope.epk);
  const iv = hexToBytes(envelope.iv);
  const ct = hexToBytes(envelope.ct);

  if (secret.length !== 32) throw new CryptoError('INVALID_KEY', 'X25519 secret must be 32 bytes');
  if (epk.length !== 32) throw new CryptoError('INVALID_ENVELOPE', 'epk must be 32 bytes');
  if (iv.length !== 12) throw new CryptoError('INVALID_ENVELOPE', 'iv must be 12 bytes');
  if (ct.length < 16) throw new CryptoError('INVALID_ENVELOPE', 'ct must include a 16-byte tag');

  const shared = x25519.getSharedSecret(secret, epk);
  const keyBytes = deriveSharedKey(shared, epk, context);
  const webcrypto = getWebCrypto();
  const key = await importAesKey(keyBytes);

  try {
    const plainBuffer = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(plainBuffer))) as T;
  } catch (error) {
    throw new CryptoError(
      'DECRYPTION_FAILED',
      `AES-GCM authentication failed (wrong key or tampered ciphertext): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** Encrypt a physical shipping address for the seller (whitepaper §3.1). */
export function encryptShippingAddress(
  address: ShippingAddress,
  recipientPubKey: string,
): Promise<EncryptedEnvelope> {
  return encryptJson(address, recipientPubKey, 'shipping');
}

/** Decrypt a shipping address with the seller's `skEnc`. */
export function decryptShippingAddress(
  envelope: EncryptedEnvelope,
  skEnc: string,
): Promise<ShippingAddress> {
  return decryptJson<ShippingAddress>(envelope, skEnc, 'shipping');
}

/** keccak256 over the concatenated envelope fields — handy as an IPFS CID stand-in. */
export function envelopeDigest(envelope: EncryptedEnvelope): string {
  // All three fields are hashed as raw bytes (ethers treats hex strings as data),
  // so the digest is over the wire format, not over an ASCII re-encoding.
  return keccak256(
    concat([utf8ToBytes('shadowbazaar/envelope/v1'), envelope.epk, envelope.iv, envelope.ct]),
  );
}
