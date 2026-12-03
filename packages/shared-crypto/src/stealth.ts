import { secp256k1 } from '@noble/curves/secp256k1';
import {
  TypedDataDomain,
  TypedDataField,
  Wallet,
  concat,
  getAddress,
  getBytes,
  hexlify,
  keccak256,
  toUtf8Bytes,
  verifyTypedData,
} from 'ethers';
import { SECP256K1_ORDER } from './constants';
import { CryptoError } from './errors';
import { bigIntToHex32, hexToBytes, randomScalar } from './utils';

/**
 * EIP-5564 stealth addresses on secp256k1 (whitepaper §3.5).
 *
 *   meta-address   = (P_spend, P_view)          33-byte compressed
 *   ephemeral      = r·G                        announced on-chain
 *   shared secret  = S = r·P_view               h = keccak256(compressed(S))
 *   view tag       = h[0]                       filters ~99.6% of announcements
 *   stealth pubkey = P_spend + (h mod n)·G
 *   stealth key    = (p_spend + h mod n) mod n  recovered by the seller only
 */

const Point = secp256k1.ProjectivePoint;

export interface StealthMetaAddress {
  spendingPubKey: string;
  viewingPubKey: string;
}

export interface DerivedStealthAddress {
  stealthAddress: string;
  /** 33-byte compressed ephemeral public key `R = r·G`. */
  ephemeralPubKey: string;
  /** First byte of `keccak256(compressed(S))`, 0..255. */
  viewTag: number;
  viewTagHex: string;
  /** `keccak256(compressed(S))` — never published in production, kept for the inspector drawer. */
  sharedHash: string;
  /** 33-byte compressed stealth public key. */
  stealthPubKey: string;
}

/** Mirrors the on-chain `Announcement` event (EIP-5564 scheme id 1). */
export interface StealthAnnouncement {
  stealthAddress: string;
  ephemeralPubKey: string;
  viewTag: number;
  caller?: string;
  metadata?: string;
}

export interface RecoveredStealthKey {
  stealthAddress: string;
  /** 32-byte stealth private key (hex) that controls `stealthAddress`. */
  stealthPrivateKey: string;
  ephemeralPubKey: string;
  viewTag: number;
}

export interface ScanStats {
  scanned: number;
  viewTagHits: number;
  /** Announcements discarded because they were malformed (off-curve key, bad address). */
  skippedInvalid: number;
}

export interface StealthWithdrawalPayload {
  stealthAddress: string;
  recipient: string;
  amount: bigint | string | number;
  relayerFee: bigint | string | number;
  nonce: bigint | string | number;
  deadline: bigint | string | number;
}

/** EIP-712 type definition — must match `StealthEscrowVault.sol` verbatim. */
export const STEALTH_WITHDRAWAL_TYPES = {
  StealthWithdrawal: [
    { name: 'stealthAddress', type: 'address' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'relayerFee', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

function assertScalar(value: bigint, label: string): bigint {
  if (value <= 0n || value >= SECP256K1_ORDER) {
    throw new CryptoError('INVALID_KEY', `${label} must be in [1, n-1]`);
  }
  return value;
}

function toPoint(publicKey: string) {
  try {
    return Point.fromHex(hexToBytes(publicKey));
  } catch (error) {
    throw new CryptoError(
      'INVALID_KEY',
      `invalid secp256k1 public key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** `address(keccak256(uncompressed_64B(P)))` — strips the 0x04 SEC1 prefix. */
function addressFromPoint(point: { toRawBytes: (compressed?: boolean) => Uint8Array }): string {
  const uncompressed = point.toRawBytes(false);
  const pub64 = uncompressed.slice(1);
  return getAddress(`0x${keccak256(pub64).slice(-40)}`);
}

function sharedHashOf(point: { toRawBytes: (compressed?: boolean) => Uint8Array }): string {
  return keccak256(point.toRawBytes(true));
}

/** Register-side: derive the 33-byte compressed meta-address from the two scalars. */
export function generateStealthMetaAddress(
  pSpendHex: string,
  pViewHex: string,
): StealthMetaAddress {
  const pSpend = assertScalar(BigInt(pSpendHex), 'pSpend');
  const pView = assertScalar(BigInt(pViewHex), 'pView');
  return {
    spendingPubKey: hexlify(secp256k1.getPublicKey(hexToBytes(bigIntToHex32(pSpend)), true)),
    viewingPubKey: hexlify(secp256k1.getPublicKey(hexToBytes(bigIntToHex32(pView)), true)),
  };
}

/**
 * Buyer-side: derive a one-time payment address for a seller's meta-address.
 * Pass `ephemeralPrivKey` only for deterministic tests.
 */
export function deriveStealthAddress(
  spendingPubKey: string,
  viewingPubKey: string,
  ephemeralPrivKey?: string,
): DerivedStealthAddress {
  const r =
    ephemeralPrivKey === undefined
      ? randomScalar(SECP256K1_ORDER)
      : assertScalar(BigInt(ephemeralPrivKey), 'ephemeralPrivKey');

  const ephemeralPoint = Point.BASE.multiply(r);
  const sharedPoint = toPoint(viewingPubKey).multiply(r);
  const sharedHash = sharedHashOf(sharedPoint);
  const sharedHashInt = BigInt(sharedHash) % SECP256K1_ORDER;

  const stealthPoint = toPoint(spendingPubKey).add(Point.BASE.multiply(sharedHashInt));
  const viewTag = getBytes(sharedHash)[0];

  return {
    stealthAddress: addressFromPoint(stealthPoint),
    ephemeralPubKey: hexlify(ephemeralPoint.toRawBytes(true)),
    viewTag,
    viewTagHex: `0x${viewTag.toString(16).padStart(2, '0')}`,
    sharedHash,
    stealthPubKey: hexlify(stealthPoint.toRawBytes(true)),
  };
}

/**
 * Seller-side: scan announcements with `pView`, then recover the matching
 * stealth private keys with `pSpend`. View-tag filtering happens before any
 * expensive EC arithmetic on the spending key.
 */
export function scanAndRecoverStealthKey(
  pSpendHex: string,
  pViewHex: string,
  announcements: readonly StealthAnnouncement[],
): RecoveredStealthKey[] {
  return scanWithStats(pSpendHex, pViewHex, announcements).matches;
}

export function scanWithStats(
  pSpendHex: string,
  pViewHex: string,
  announcements: readonly StealthAnnouncement[],
): { matches: RecoveredStealthKey[]; stats: ScanStats } {
  const pSpend = assertScalar(BigInt(pSpendHex), 'pSpend');
  const pView = assertScalar(BigInt(pViewHex), 'pView');
  const spendingPubKey = hexlify(secp256k1.getPublicKey(hexToBytes(bigIntToHex32(pSpend)), true));

  const matches: RecoveredStealthKey[] = [];
  let viewTagHits = 0;
  let skippedInvalid = 0;

  for (const announcement of announcements) {
    // Announcements come from a public event log: anyone can emit one, including
    // an off-curve `ephemeralPubKey` or a malformed address. A single bad event
    // must never abort the seller's whole scan (public-chain DoS).
    try {
      const ephemeralPoint = toPoint(announcement.ephemeralPubKey);
      const sharedPoint = ephemeralPoint.multiply(pView);
      const sharedHash = sharedHashOf(sharedPoint);
      const viewTag = getBytes(sharedHash)[0];

      if (viewTag !== announcement.viewTag) continue;
      viewTagHits += 1;

      const sharedHashInt = BigInt(sharedHash) % SECP256K1_ORDER;
      const stealthPoint = toPoint(spendingPubKey).add(Point.BASE.multiply(sharedHashInt));
      const announcedAddress = getAddress(announcement.stealthAddress);

      if (addressFromPoint(stealthPoint).toLowerCase() !== announcedAddress.toLowerCase()) {
        continue;
      }

      const stealthPrivateKey = (pSpend + sharedHashInt) % SECP256K1_ORDER;
      matches.push({
        stealthAddress: announcedAddress,
        stealthPrivateKey: bigIntToHex32(stealthPrivateKey),
        ephemeralPubKey: announcement.ephemeralPubKey,
        viewTag,
      });
    } catch {
      // Malformed announcement — skip it and keep scanning the rest.
      skippedInvalid += 1;
    }
  }

  return { matches, stats: { scanned: announcements.length, viewTagHits, skippedInvalid } };
}

function normalizePayload(payload: StealthWithdrawalPayload) {
  return {
    stealthAddress: getAddress(payload.stealthAddress),
    recipient: getAddress(payload.recipient),
    amount: BigInt(payload.amount),
    relayerFee: BigInt(payload.relayerFee),
    nonce: BigInt(payload.nonce),
    deadline: BigInt(payload.deadline),
  };
}

/**
 * Gasless withdrawal: sign the EIP-712 payload with the recovered stealth key.
 * The stealth address never needs ETH — the relayer pays gas.
 */
export async function signStealthWithdrawalEIP712(
  stealthPrivateKey: string,
  domain: TypedDataDomain,
  payload: StealthWithdrawalPayload,
): Promise<string> {
  const normalized = normalizePayload(payload);
  const wallet = new Wallet(bigIntToHex32(BigInt(stealthPrivateKey)));

  if (wallet.address.toLowerCase() !== normalized.stealthAddress.toLowerCase()) {
    throw new CryptoError(
      'SIGNER_MISMATCH',
      `stealth key controls ${wallet.address}, not ${normalized.stealthAddress}`,
    );
  }

  return wallet.signTypedData(
    domain,
    STEALTH_WITHDRAWAL_TYPES as unknown as Record<string, TypedDataField[]>,
    normalized,
  );
}

/** Counterpart used by the relayer pre-flight and by tests. */
export function recoverStealthWithdrawalSigner(
  domain: TypedDataDomain,
  payload: StealthWithdrawalPayload,
  signature: string,
): string {
  return verifyTypedData(
    domain,
    STEALTH_WITHDRAWAL_TYPES as unknown as Record<string, TypedDataField[]>,
    normalizePayload(payload),
    signature,
  );
}

/** EIP-712 digest — handy for logging / the crypto inspector drawer. */
export function stealthWithdrawalDomain(
  chainId: number | bigint,
  verifyingContract: string,
  name = 'ShadowBazaar Stealth Escrow',
  version = '1',
): TypedDataDomain {
  return { name, version, chainId, verifyingContract };
}

/** Build the calldata-shaped payload the relayer posts to `/api/relay/stealth-withdraw`. */
export function encodeStealthWithdrawalRequest(
  payload: StealthWithdrawalPayload,
  signature: string,
): Record<string, string> {
  const normalized = normalizePayload(payload);
  return {
    stealthAddress: normalized.stealthAddress,
    recipient: normalized.recipient,
    amount: normalized.amount.toString(),
    relayerFee: normalized.relayerFee.toString(),
    nonce: normalized.nonce.toString(),
    deadline: normalized.deadline.toString(),
    signature,
  };
}

/** Domain separator components must be stable across client and relayer. */
export function stealthDomainDigestInput(domain: TypedDataDomain): string {
  return keccak256(
    concat([
      toUtf8Bytes('shadowbazaar/stealth-withdrawal-domain'),
      toUtf8Bytes(String(domain.chainId ?? 0)),
      toUtf8Bytes(String(domain.verifyingContract ?? '')),
    ]),
  );
}
