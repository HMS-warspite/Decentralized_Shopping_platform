import { concat, getBytes, hexlify, keccak256, toBeHex, toUtf8Bytes, zeroPadValue } from 'ethers';
import { SNARK_SCALAR_FIELD } from './constants';
import { CryptoError } from './errors';

/** Reduce any integer into the BN254 scalar field. */
export function modField(value: bigint): bigint {
  const reduced = value % SNARK_SCALAR_FIELD;
  return reduced < 0n ? reduced + SNARK_SCALAR_FIELD : reduced;
}

/** Encode a bigint as a 32-byte big-endian hex string (== `abi.encodePacked(uint256)`). */
export function bigIntToHex32(value: bigint): string {
  if (value < 0n) throw new CryptoError('INVALID_ARGUMENT', 'cannot encode negative bigint');
  return zeroPadValue(toBeHex(value), 32);
}

export function hexToBigInt(hex: string): bigint {
  return BigInt(hex);
}

export function bytesToHex(bytes: Uint8Array): string {
  return hexlify(bytes);
}

export function hexToBytes(hex: string): Uint8Array {
  return getBytes(hex);
}

export function utf8ToBytes(value: string): Uint8Array {
  return toUtf8Bytes(value);
}

/** `abi.encodePacked(...parts)` for byte-aligned parts. */
export function concatHex(parts: readonly string[]): string {
  return concat([...parts]);
}

/** `keccak256(abi.encodePacked(...parts))`. */
export function keccakHex(parts: readonly string[]): string {
  return keccak256(concatHex(parts));
}

/** Byte-wise XOR of two equal-length hex strings. */
export function xorHex(left: string, right: string): string {
  const a = getBytes(left);
  const b = getBytes(right);
  if (a.length !== b.length) {
    throw new CryptoError(
      'INVALID_ARGUMENT',
      `xorHex length mismatch: ${a.length} vs ${b.length}`,
    );
  }
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i];
  return hexlify(out);
}

interface RandomSource {
  getRandomValues?: <T extends Uint8Array>(array: T) => T;
}

/** Cryptographically secure random bytes (WebCrypto — Node 20+ and browsers). */
export function randomBytes(length: number): Uint8Array {
  const source = (globalThis as { crypto?: RandomSource }).crypto;
  if (!source?.getRandomValues) {
    throw new CryptoError('NO_RNG', 'globalThis.crypto.getRandomValues is unavailable');
  }
  const out = new Uint8Array(length);
  source.getRandomValues(out);
  return out;
}

/** Random scalar in `[1, modulus)` derived from `byteLength` random bytes. */
export function randomScalar(modulus: bigint, byteLength = 32): bigint {
  for (;;) {
    const candidate = BigInt(hexlify(randomBytes(byteLength))) % modulus;
    if (candidate !== 0n) return candidate;
  }
}

/** Assert a bigint is a canonical field element. */
export function assertFieldElement(value: bigint, label = 'value'): bigint {
  if (value < 0n || value >= SNARK_SCALAR_FIELD) {
    throw new CryptoError('INVALID_FIELD_ELEMENT', `${label} is not a BN254 field element`);
  }
  return value;
}

/** Reject `bytes32(0)` / malformed 32-byte hex. */
export function assertBytes32(hex: string, label = 'value'): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new CryptoError('INVALID_ARGUMENT', `${label} must be a 32-byte hex string`);
  }
  return hex.toLowerCase();
}
