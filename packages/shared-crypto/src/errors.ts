/** Typed error used across the crypto library so callers can branch on `code`. */
export class CryptoError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CryptoError';
  }
}

export type CryptoErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_FIELD_ELEMENT'
  | 'INVALID_KEY'
  | 'INVALID_SIGNATURE'
  | 'INVALID_ENVELOPE'
  | 'NO_RNG'
  | 'NO_WEBCRYPTO'
  | 'TREE_FULL'
  | 'LEAF_NOT_FOUND'
  | 'BMT_DEPTH_OUT_OF_RANGE'
  | 'ENC_ROOT_MISMATCH'
  | 'DECRYPTION_FAILED'
  | 'SIGNER_MISMATCH';
