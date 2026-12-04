/**
 * Shape of the public product document stored on IPFS.
 *
 * DOM-free so the worker (and any future SSR pass) can import it.
 */

import type { ProductType } from '@/lib/protocol';

/**
 * Everything the marketplace needs to render a card, plus — for digital goods —
 * the five fields that make the ciphertext recoverable.
 *
 * `fileLength` is mandatory on the digital track: the BMT pads the final chunk
 * and rounds the leaf count to a power of two, so without it the buyer cannot
 * tell where the real file ends.
 */
export interface ProductMetadata {
  version: 1;
  name: string;
  description: string;
  type: ProductType;
  /** Optional data-URL thumbnail (kept small; the dev store caps at 5 MiB). */
  image?: string;
  category?: string;
  createdAt: number;

  /** Digital only — required for a lossless download. */
  fileName?: string;
  mimeType?: string;
  fileLength?: number;
  encryptedFileCID?: string;
  plainRoot?: string;
  encRoot?: string;
  keyHash?: string;
  bmtDepth?: number;
}

/** Parse a metadata document defensively — it is attacker-controlled input. */
export function parseProductMetadata(raw: unknown): ProductMetadata | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Partial<ProductMetadata>;
  if (typeof value.name !== 'string') return undefined;

  return {
    version: 1,
    name: value.name,
    description: typeof value.description === 'string' ? value.description : '',
    type: value.type === 'digital' ? 'digital' : 'physical',
    image: typeof value.image === 'string' ? value.image : undefined,
    category: typeof value.category === 'string' ? value.category : undefined,
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
    fileName: typeof value.fileName === 'string' ? value.fileName : undefined,
    mimeType: typeof value.mimeType === 'string' ? value.mimeType : undefined,
    fileLength: typeof value.fileLength === 'number' ? value.fileLength : undefined,
    encryptedFileCID: typeof value.encryptedFileCID === 'string' ? value.encryptedFileCID : undefined,
    plainRoot: typeof value.plainRoot === 'string' ? value.plainRoot : undefined,
    encRoot: typeof value.encRoot === 'string' ? value.encRoot : undefined,
    keyHash: typeof value.keyHash === 'string' ? value.keyHash : undefined,
    bmtDepth: typeof value.bmtDepth === 'number' ? value.bmtDepth : undefined,
  };
}
