/**
 * Display helpers. Pure formatting only — no chain access, no crypto.
 */

import { formatEther } from 'viem';

/** `0x1234…abcd` */
export function shortAddress(address: string, lead = 6, tail = 4): string {
  if (!address) return '—';
  if (address.length <= lead + tail + 2) return address;
  return `${address.slice(0, lead)}…${address.slice(-tail)}`;
}

/** `0x1234…abcd` for hashes, with a longer tail. */
export function shortHash(hash: string): string {
  return shortAddress(hash, 10, 8);
}

/** Trim trailing zeros of an ETH amount: `1.0` -> `1`, `0.2500` -> `0.25`. */
export function formatEth(wei: bigint | string | undefined, maxDecimals = 5): string {
  if (wei === undefined) return '—';
  const value = typeof wei === 'bigint' ? wei : BigInt(wei);
  const text = formatEther(value);
  if (!text.includes('.')) return text;

  const [whole, fraction] = text.split('.');
  const trimmed = fraction.slice(0, maxDecimals).replace(/0+$/, '');
  return trimmed.length > 0 ? `${whole}.${trimmed}` : whole;
}

/** Basis points -> `41.02%`. */
export function formatBps(bps: number | bigint): string {
  const value = typeof bps === 'bigint' ? Number(bps) : bps;
  return `${(value / 100).toFixed(2)}%`;
}

/** Unix seconds -> `2d 4h`, `18m`, `just now`. */
export function formatDuration(seconds: number): string {
  if (seconds <= 0) return 'expired';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/** Relative "x ago" for event feeds. */
export function timeAgo(unixSeconds: number): string {
  const delta = Math.floor(Date.now() / 1000) - unixSeconds;
  if (delta < 45) return 'just now';
  return `${formatDuration(delta)} ago`;
}

/** Bytes -> `1.4 MiB` / `820 B`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/** Copy-to-clipboard with a silent failure (insecure contexts have no clipboard). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Shorten a long hex blob for inline display. */
export function truncateHex(value: string, head = 18, tail = 10): string {
  if (!value) return '—';
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}
