/**
 * IPFS adapter — dual mode.
 *
 *   VITE_PINATA_JWT set   -> Pinata pinning API (public IPFS)
 *   otherwise             -> the relayer's `/api/ipfs-dev` offline store
 *
 * Both paths return a CID and both read through `fetchJson` / `fetchBytes`, so
 * no page needs to know which one is active. That is what lets the whole demo
 * run with zero accounts and zero network access.
 */

import { RELAYER_URL } from '@/config/chain';
import type { ProductMetadata } from '@/lib/bmt';

const PINATA_JWT = import.meta.env.VITE_PINATA_JWT;
const GATEWAY = (import.meta.env.VITE_IPFS_GATEWAY ?? 'https://gateway.pinata.cloud/ipfs').replace(
  /\/+$/,
  '',
);

export type IpfsMode = 'pinata' | 'dev';

export const IPFS_MODE: IpfsMode = PINATA_JWT ? 'pinata' : 'dev';

/** A stored blob: the bare CID plus the `ipfs://` URI used on-chain. */
export interface IpfsRef {
  cid: string;
  uri: string;
}

/** Strip an `ipfs://` scheme so both forms are accepted everywhere. */
export function normalizeCid(value: string): string {
  return value.replace(/^ipfs:\/\//, '').trim();
}

/** `ipfs://<cid>` as stored in `metadataCID` / `encryptedFileCID`. */
export function toUri(cid: string): string {
  return `ipfs://${normalizeCid(cid)}`;
}

async function pinataJson(value: unknown): Promise<IpfsRef> {
  const response = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${PINATA_JWT}`,
    },
    body: JSON.stringify({ pinataContent: value, pinataMetadata: { name: 'shadowbazaar' } }),
  });
  if (!response.ok) {
    throw new Error(`Pinata rejected the upload (${response.status}): ${await response.text()}`);
  }
  const payload = (await response.json()) as { IpfsHash: string };
  return { cid: payload.IpfsHash, uri: toUri(payload.IpfsHash) };
}

async function pinataBytes(bytes: Uint8Array, fileName: string): Promise<IpfsRef> {
  const form = new FormData();
  // Copy into a fresh ArrayBuffer so the Blob type is unambiguous.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  form.append('file', new Blob([copy], { type: 'application/octet-stream' }), fileName);

  const response = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: { authorization: `Bearer ${PINATA_JWT}` },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Pinata rejected the upload (${response.status}): ${await response.text()}`);
  }
  const payload = (await response.json()) as { IpfsHash: string };
  return { cid: payload.IpfsHash, uri: toUri(payload.IpfsHash) };
}

async function devUpload(body: unknown): Promise<IpfsRef> {
  const response = await fetch(`${RELAYER_URL}/api/ipfs-dev`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`offline IPFS store rejected the upload (${response.status}): ${text.slice(0, 300)}`);
  }
  const payload = (await response.json()) as { cid: string; uri?: string };
  return { cid: payload.cid, uri: payload.uri ?? toUri(payload.cid) };
}

/** Upload a JSON document. */
export async function uploadJson(value: unknown): Promise<IpfsRef> {
  return IPFS_MODE === 'pinata' ? pinataJson(value) : devUpload({ content: value });
}

/** Upload raw bytes (the FairSwap ciphertext bundle). */
export async function uploadBytes(bytes: Uint8Array, fileName = 'payload.bin'): Promise<IpfsRef> {
  if (IPFS_MODE === 'pinata') return pinataBytes(bytes, fileName);

  // base64 keeps the request JSON-only, so the offline store needs no multipart
  // parser and the 5 MiB cap applies to the decoded size.
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return devUpload({
    content: btoa(binary),
    encoding: 'base64',
    contentType: 'application/octet-stream',
  });
}

/** Read a JSON document by CID or `ipfs://` URI. */
export async function fetchJson<T = unknown>(cidOrUri: string): Promise<T> {
  const cid = normalizeCid(cidOrUri);
  const url = IPFS_MODE === 'pinata' ? `${GATEWAY}/${cid}` : `${RELAYER_URL}/api/ipfs-dev/${cid}`;

  const response = await fetch(url);
  if (!response.ok) throw new Error(`cannot load ${cid} (${response.status})`);
  return (await response.json()) as T;
}

/** Read raw bytes by CID or `ipfs://` URI. */
export async function fetchBytes(cidOrUri: string): Promise<Uint8Array> {
  const cid = normalizeCid(cidOrUri);
  const url = IPFS_MODE === 'pinata' ? `${GATEWAY}/${cid}` : `${RELAYER_URL}/api/ipfs-dev/${cid}`;

  const response = await fetch(url);
  if (!response.ok) throw new Error(`cannot load ${cid} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Load product metadata, tolerating a missing or malformed document. */
export async function fetchProductMetadata(cidOrUri: string): Promise<ProductMetadata | undefined> {
  if (!cidOrUri) return undefined;
  try {
    return (await fetchJson<ProductMetadata>(cidOrUri)) ?? undefined;
  } catch {
    return undefined;
  }
}
