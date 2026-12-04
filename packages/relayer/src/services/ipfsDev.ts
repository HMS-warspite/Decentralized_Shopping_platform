/**
 * Offline IPFS stand-in for development.
 *
 * Phase 5 must run end-to-end with no Pinata account and no network. This store
 * gives the frontend the same content-addressing contract it gets from a real
 * pinning service, but locally:
 *
 *   POST /api/ipfs-dev  ->  { cid }
 *   GET  /api/ipfs-dev/:cid  ->  the exact bytes that were stored
 *
 * The CID is `local-<sha256(content)>`, so the same payload always maps to the
 * same identifier (that is what makes it "content addressed") and a client can
 * verify integrity by re-hashing. JSON is canonicalised with sorted keys before
 * hashing, otherwise two structurally identical objects would produce different
 * CIDs depending on property order.
 *
 * Payloads live on disk so a restart does not orphan the CIDs that are already
 * embedded in on-chain metadata.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Metadata describing one stored blob. */
export interface IpfsDevEntry {
  cid: string;
  size: number;
  contentType: string;
  createdAt: string;
}

/** Thrown when a payload exceeds the configured cap (mapped to HTTP 413). */
export class IpfsDevTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`payload of ${size} bytes exceeds the ${maxBytes}-byte limit`);
    this.name = 'IpfsDevTooLargeError';
  }
}

/** Thrown when a CID is syntactically invalid (mapped to HTTP 400). */
export class IpfsDevInvalidCidError extends Error {
  constructor(readonly cid: string) {
    super(`invalid local CID "${cid}"`);
    this.name = 'IpfsDevInvalidCidError';
  }
}

const CID_PREFIX = 'local-';
const CID_PATTERN = /^local-[0-9a-f]{64}$/;

/**
 * Deterministic JSON serialisation: object keys are sorted recursively so that
 * `{a:1,b:2}` and `{b:2,a:1}` hash identically.
 */
export function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>();

  const walk = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input;
    if (seen.has(input as object)) {
      throw new TypeError('cannot canonicalise a circular structure');
    }
    seen.add(input as object);

    try {
      if (Array.isArray(input)) return input.map(walk);

      const source = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        sorted[key] = walk(source[key]);
      }
      return sorted;
    } finally {
      // Leave the node before returning. Without this, the same object reused in
      // two sibling positions (`{a: shared, b: shared}`) would be reported as a
      // cycle even though the structure is a perfectly serialisable DAG.
      seen.delete(input as object);
    }
  };

  return JSON.stringify(walk(value));
}

/** `sha256(bytes)` as lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

/** Content address for a byte payload. */
export function cidForBytes(bytes: Uint8Array): string {
  return `${CID_PREFIX}${sha256Hex(bytes)}`;
}

/** True when `cid` is one of ours (also blocks path traversal). */
export function isLocalCid(cid: string): boolean {
  return CID_PATTERN.test(cid);
}

export class IpfsDevStore {
  private readonly index = new Map<string, IpfsDevEntry>();

  constructor(
    private readonly options: { dir: string; maxBytes: number },
  ) {}

  /** Root directory holding `<cid>.bin` / `<cid>.meta.json` pairs. */
  get directory(): string {
    return this.options.dir;
  }

  private assertSize(size: number): void {
    if (size > this.options.maxBytes) {
      throw new IpfsDevTooLargeError(size, this.options.maxBytes);
    }
  }

  private blobPath(cid: string): string {
    return path.join(this.options.dir, `${cid}.bin`);
  }

  private metaPath(cid: string): string {
    return path.join(this.options.dir, `${cid}.meta.json`);
  }

  /** Store raw bytes under their content address. Idempotent. */
  async putBytes(bytes: Uint8Array, contentType = 'application/octet-stream'): Promise<IpfsDevEntry> {
    this.assertSize(bytes.byteLength);
    const cid = cidForBytes(bytes);

    const cached = this.index.get(cid);
    if (cached) return cached;

    await mkdir(this.options.dir, { recursive: true });
    const entry: IpfsDevEntry = {
      cid,
      size: bytes.byteLength,
      contentType,
      createdAt: new Date().toISOString(),
    };
    await writeFile(this.blobPath(cid), bytes);
    await writeFile(this.metaPath(cid), JSON.stringify(entry), 'utf8');
    this.index.set(cid, entry);
    return entry;
  }

  /** Store a JSON document (canonicalised, `application/json`). */
  async putJson(value: unknown): Promise<IpfsDevEntry> {
    const text = stableStringify(value);
    return this.putBytes(new TextEncoder().encode(text), 'application/json');
  }

  /** Read a blob back, or `undefined` when the CID is unknown. */
  async get(cid: string): Promise<{ entry: IpfsDevEntry; bytes: Uint8Array } | undefined> {
    if (!isLocalCid(cid)) throw new IpfsDevInvalidCidError(cid);

    const cached = this.index.get(cid);
    if (cached) {
      try {
        return { entry: cached, bytes: new Uint8Array(await readFile(this.blobPath(cid))) };
      } catch {
        // The index is a cache, the disk is the source of truth. A blob removed
        // behind our back (tmp cleanup, manual delete) must surface as a 404,
        // not a 500, so drop the stale entry and fall through to the disk probe.
        this.index.delete(cid);
      }
    }

    // Cold start: rebuild the index entry from disk.
    try {
      const [blob, metaRaw] = await Promise.all([
        readFile(this.blobPath(cid)),
        readFile(this.metaPath(cid), 'utf8'),
      ]);
      const entry = JSON.parse(metaRaw) as IpfsDevEntry;
      this.index.set(cid, entry);
      return { entry, bytes: new Uint8Array(blob) };
    } catch {
      return undefined;
    }
  }

  /** Whether the CID is present (cheap disk probe, no body read). */
  async has(cid: string): Promise<boolean> {
    if (!isLocalCid(cid)) return false;
    if (this.index.has(cid)) return true;
    try {
      await stat(this.blobPath(cid));
      return true;
    } catch {
      return false;
    }
  }
}
