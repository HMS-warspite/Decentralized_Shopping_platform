/**
 * View-tag parsing.
 *
 * `Announcement.metadata` is attacker-controlled. `BigInt('0x')` throws, and a
 * throw inside the scan loop would break the seller's whole payment radar — the
 * exact failure the worker's per-announcement guard is meant to absorb. Parsing
 * must therefore be total: every input yields a number.
 */

import { describe, expect, it } from 'vitest';

import { isValidViewTag, parseViewTag } from '@/lib/announcements';

describe('parseViewTag', () => {
  it('reads the first byte of the metadata blob', () => {
    expect(parseViewTag('0x1f')).toBe(0x1f);
    expect(parseViewTag('0x00')).toBe(0);
    expect(parseViewTag('0xff')).toBe(255);
  });

  it('ignores trailing bytes', () => {
    expect(parseViewTag('0x1fdeadbeef')).toBe(0x1f);
    expect(parseViewTag('0x07' + '00'.repeat(32))).toBe(7);
  });

  it('accepts a bare hex string without the 0x prefix', () => {
    expect(parseViewTag('1f')).toBe(0x1f);
  });

  it('rejects a non-hex prefix instead of prefix-parsing it', () => {
    // `Number.parseInt('1z', 16) === 1` — a permissive parse would invent a tag.
    expect(parseViewTag('0x1z')).toBe(-1);
    expect(parseViewTag('0xzz')).toBe(-1);
    expect(parseViewTag('0xg1')).toBe(-1);
    // A valid pair followed by junk is still fine: only the first byte matters.
    expect(parseViewTag('0x1fzz')).toBe(0x1f);
  });

  it('returns -1 for empty, missing or unparsable input', () => {
    // `BigInt('0x')` is the crash this replaces.
    expect(parseViewTag('0x')).toBe(-1);
    expect(parseViewTag('')).toBe(-1);
    expect(parseViewTag(undefined)).toBe(-1);
    expect(parseViewTag(null)).toBe(-1);
    expect(parseViewTag('0x')).not.toBeNaN();
  });

  it('never throws, whatever the chain sends', () => {
    const hostile = ['0x', '0x0', '0xzz', '0x-1', '0x' + 'f'.repeat(1000), 'x'];

    for (const value of hostile) {
      expect(() => parseViewTag(value)).not.toThrow();
      const tag = parseViewTag(value);
      expect(Number.isInteger(tag)).toBe(true);
    }
  });

  it('marks only 0..255 as a usable view tag', () => {
    expect(isValidViewTag(parseViewTag('0x1f'))).toBe(true);
    expect(isValidViewTag(parseViewTag('0x'))).toBe(false);
    expect(isValidViewTag(300)).toBe(false);
  });
});
