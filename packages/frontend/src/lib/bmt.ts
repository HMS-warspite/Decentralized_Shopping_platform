/**
 * Public product metadata + browser download helpers.
 *
 * The on-chain commitment only stores roots and hashes; the metadata JSON is the
 * only place the original file name, MIME type and — critically — `fileLength`
 * survive. The BMT pads the last chunk and rounds the leaf count up to a power
 * of two, so the ciphertext alone cannot reveal the real size; the buyer feeds
 * `fileLength` back into `verifyDecryptedBMT(..., { expectedFileLength })` to
 * strip the padding losslessly.
 */

import type { ProductType } from '@/lib/protocol';

export type { ProductMetadata } from '@/lib/bmtTypes';
export { parseProductMetadata } from '@/lib/bmtTypes';

/** Trigger a browser download for an in-memory blob. */
export function downloadBlob(
  bytes: Uint8Array,
  fileName: string,
  mimeType = 'application/octet-stream',
): void {
  // Copy into a fresh ArrayBuffer: `Blob` rejects a view over a larger buffer.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: mimeType }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoke on the next tick so Safari has time to start the download.
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** Download a JSON document (receipts, metadata). */
export function downloadJson(value: unknown, fileName: string): void {
  const text = JSON.stringify(value, null, 2);
  downloadBlob(new TextEncoder().encode(text), fileName, 'application/json');
}

/** Convenience for the listing form's type selector. */
export function productTypeLabel(type: ProductType): string {
  return type === 'digital' ? 'Digital' : 'Physical';
}
