/**
 * EIP-5564 `Announcement` helpers.
 *
 * The vault emits `metadata` as `bytes`; by convention the first byte is the
 * view tag. It is attacker-controlled data on a public chain, so it must never
 * be fed straight into `BigInt()` — `BigInt('0x')` throws a SyntaxError, and a
 * throw inside the scan loop is exactly the DoS the worker's try/catch exists to
 * survive. Parsing here returns `-1` ("unknown") instead, which simply never
 * matches a real view tag.
 */

/** Parse the view tag out of an `Announcement.metadata` hex blob. */
export function parseViewTag(metadata: string | undefined | null): number {
  if (!metadata) return -1;

  const hex = metadata.startsWith('0x') ? metadata.slice(2) : metadata;
  if (hex.length < 2) return -1;
  // `Number.parseInt('1z', 16)` returns 1 — a permissive prefix parse would turn
  // garbage into a plausible view tag and waste EC operations. Require two real
  // hex digits before converting.
  if (!/^[0-9a-fA-F]{2}/.test(hex)) return -1;

  const tag = Number.parseInt(hex.slice(0, 2), 16);
  return Number.isNaN(tag) ? -1 : tag;
}

/** True when a parsed view tag could be a real one (`0..255`). */
export function isValidViewTag(viewTag: number): boolean {
  return Number.isInteger(viewTag) && viewTag >= 0 && viewTag <= 255;
}
