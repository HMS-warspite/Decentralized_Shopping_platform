/**
 * Persisted wagmi state hygiene.
 *
 * Two facts about `@wagmi/core` v2 drive everything here:
 *
 * 1. `createStorage({ key })` namespaces every item as `${key}.${item}`, and the
 *    persist middleware uses `name: 'store'` — so the real localStorage key is
 *    `shadowbazaar.wagmi.v1.store` (plus `.recentConnectorId`).
 * 2. `partialize` writes `connections` as `{ __type: 'Map', value: [[key, conn]] }`
 *    and the official `deserialize` revives it into a real `Map`. Parsing with
 *    bare `JSON.parse` therefore yields an object whose keys are `__type`/`value`,
 *    which looks like "no connections" — the snapshot gets dropped and the user is
 *    logged out on every refresh.
 *
 * So: revive with wagmi's own `deserialize` first, then validate a shape that may
 * be either a `Map` or a plain object.
 */

import { deserialize as wagmiDeserialize } from 'wagmi';

/** Storage prefix handed to `createStorage`. */
export const WAGMI_STORAGE_KEY = 'shadowbazaar.wagmi.v1';

/** Real localStorage keys (`createStorage` appends the item name). */
export const WAGMI_STORE_ITEM = `${WAGMI_STORAGE_KEY}.store`;
export const WAGMI_RECENT_CONNECTOR_ITEM = `${WAGMI_STORAGE_KEY}.recentConnectorId`;

/** Minimal shape of a persisted connector (data only, never methods). */
export interface PersistedConnector {
  id: string;
  name: string;
  type: string;
  uid: string;
}

export interface PersistedConnection {
  accounts: readonly string[];
  chainId?: number;
  connector: PersistedConnector;
}

export interface PersistedWagmiState {
  state: {
    chainId?: number;
    connections: Map<string, PersistedConnection> | Record<string, PersistedConnection>;
    current?: string;
  };
  version: number;
}

export type SnapshotCheck =
  | { ok: true; value: PersistedWagmiState }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Normalise `state.connections` to `[key, value]` pairs.
 *
 * Accepts a revived `Map`, the raw `{ __type: 'Map', value: [...] }` marker (what
 * is on disk before `deserialize`), and a plain object (older snapshots).
 */
function connectionEntries(connections: unknown): Array<[string, unknown]> | undefined {
  if (connections instanceof Map) {
    return Array.from(connections.entries()).map(([key, value]) => [String(key), value]);
  }

  if (isRecord(connections)) {
    if (connections.__type === 'Map' && Array.isArray(connections.value)) {
      return (connections.value as unknown[])
        .filter((entry): entry is [unknown, unknown] => Array.isArray(entry) && entry.length === 2)
        .map(([key, value]) => [String(key), value]);
    }
    return Object.entries(connections);
  }

  return undefined;
}

/**
 * Validate a decoded snapshot.
 *
 * Rejects anything whose shape would make wagmi hydrate a half-built connection:
 * a connector without a uid, accounts that are not strings, `current` pointing at
 * a connection that does not exist.
 */
export function checkSnapshot(parsed: unknown): SnapshotCheck {
  if (!isRecord(parsed)) return { ok: false, reason: 'not an object' };
  if (typeof parsed.version !== 'number') return { ok: false, reason: 'missing version' };

  const state = parsed.state;
  if (!isRecord(state)) return { ok: false, reason: 'missing state' };

  const entries = connectionEntries(state.connections);
  if (!entries) return { ok: false, reason: 'missing connections' };

  for (const [key, raw] of entries) {
    if (!isRecord(raw)) return { ok: false, reason: `connection ${key} is not an object` };

    const connector = raw.connector;
    if (!isRecord(connector)) return { ok: false, reason: `connection ${key} has no connector` };
    for (const field of ['id', 'name', 'type', 'uid'] as const) {
      if (!isNonEmptyString(connector[field])) {
        return { ok: false, reason: `connection ${key} connector.${field} is missing` };
      }
    }

    const accounts = raw.accounts;
    if (!Array.isArray(accounts) || accounts.some((account) => typeof account !== 'string')) {
      return { ok: false, reason: `connection ${key} accounts are malformed` };
    }
  }

  if (state.current !== undefined && !isNonEmptyString(state.current)) {
    return { ok: false, reason: 'current is not a string' };
  }
  if (isNonEmptyString(state.current) && !entries.some(([key]) => key === state.current)) {
    return { ok: false, reason: 'current points at an unknown connection' };
  }

  return { ok: true, value: parsed as unknown as PersistedWagmiState };
}

/**
 * Parse + validate a raw storage string.
 *
 * Uses wagmi's `deserialize` so `Map` and `bigint` markers are revived before the
 * shape check — otherwise every valid snapshot looks malformed.
 */
export function parseSnapshot(raw: string | null | undefined): SnapshotCheck {
  if (!raw) return { ok: false, reason: 'empty' };

  let parsed: unknown;
  try {
    parsed = wagmiDeserialize(raw);
  } catch {
    return { ok: false, reason: 'invalid JSON' };
  }

  return checkSnapshot(parsed);
}

/**
 * `deserialize` for `createStorage`: return `undefined` for anything that would
 * hydrate a broken connection, so wagmi starts from a clean state instead.
 *
 * The revived value (with a real `Map`) is returned as-is — returning the raw
 * JSON would break wagmi's own consumers.
 */
export function deserializeWagmiState<T>(value: string): T | undefined {
  const result = parseSnapshot(value);
  return result.ok ? (result.value as unknown as T) : undefined;
}

/** True when `connector` is a live instance rather than deserialised data. */
export function isLiveConnector(connector: unknown): boolean {
  return (
    typeof connector === 'object' &&
    connector !== null &&
    typeof (connector as { getChainId?: unknown }).getChainId === 'function'
  );
}

/** Remove both keys wagmi writes under our prefix. */
function removeAll(storage: Storage): void {
  storage.removeItem(WAGMI_STORE_ITEM);
  storage.removeItem(WAGMI_RECENT_CONNECTOR_ITEM);
}

/**
 * Drop the persisted snapshot if it is unusable.
 *
 * Runs before the config is created, so a broken snapshot never even reaches
 * wagmi's hydration path. Returns true when something was removed.
 */
export function purgeInvalidSnapshot(storage: Storage | undefined): boolean {
  if (!storage) return false;

  try {
    const raw = storage.getItem(WAGMI_STORE_ITEM);
    if (raw === null) return false;
    if (parseSnapshot(raw).ok) return false;
    removeAll(storage);
    return true;
  } catch {
    // Storage can be disabled entirely (private mode / blocked cookies).
    return false;
  }
}

/** Remove the snapshot unconditionally (used when the wallet link is broken). */
export function clearSnapshot(storage: Storage | undefined): void {
  if (!storage) return;
  try {
    removeAll(storage);
  } catch {
    // Ignore: nothing to clean if storage is unavailable.
  }
}
