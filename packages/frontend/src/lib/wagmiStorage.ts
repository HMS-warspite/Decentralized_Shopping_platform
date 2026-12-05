/**
 * Persisted wagmi state hygiene.
 *
 * wagmi writes `{ state, version }` into storage and rehydrates it on start-up.
 * The `connector` field inside that JSON is **plain data** (`id/name/type/uid`),
 * not a live `Connector` instance — wagmi is supposed to look the real one up by
 * `uid`. When the lookup fails (a config rebuilt by Vite HMR gets fresh uids, or
 * the key is left over from another build) the app can end up holding the plain
 * object as if it were a connector, and the first wallet call dies with
 *
 *     connection.connector.getChainId is not a function
 *
 * Everything here is pure so it can be unit-tested without a browser.
 */

/** Storage key. Bumping the suffix invalidates every older snapshot. */
export const WAGMI_STORAGE_KEY = 'shadowbazaar.wagmi.v1';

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
    connections: Record<string, PersistedConnection>;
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
  if (!isRecord(state.connections)) return { ok: false, reason: 'missing connections' };

  const connections = state.connections as Record<string, unknown>;
  for (const [key, raw] of Object.entries(connections)) {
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
  if (isNonEmptyString(state.current) && !(state.current in connections)) {
    return { ok: false, reason: 'current points at an unknown connection' };
  }

  return { ok: true, value: parsed as unknown as PersistedWagmiState };
}

/** Parse + validate a raw storage string. */
export function parseSnapshot(raw: string | null | undefined): SnapshotCheck {
  if (!raw) return { ok: false, reason: 'empty' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid JSON' };
  }

  return checkSnapshot(parsed);
}

/**
 * `deserialize` for `createStorage`: return `undefined` for anything that would
 * hydrate a broken connection, so wagmi starts from a clean state instead.
 */
export function deserializeWagmiState<T>(value: string): T | undefined {
  const result = parseSnapshot(value);
  return result.ok ? (result.value as T) : undefined;
}

/** True when `connector` is a live instance rather than deserialised data. */
export function isLiveConnector(connector: unknown): boolean {
  return (
    typeof connector === 'object' &&
    connector !== null &&
    typeof (connector as { getChainId?: unknown }).getChainId === 'function'
  );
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
    const raw = storage.getItem(WAGMI_STORAGE_KEY);
    if (raw === null) return false;
    if (parseSnapshot(raw).ok) return false;
    storage.removeItem(WAGMI_STORAGE_KEY);
    return true;
  } catch {
    // Storage can be disabled entirely (private mode / blocked cookies).
    return false;
  }
}

/** Remove the snapshot unconditionally (used when the wallet link is broken). */
export function clearSnapshot(storage: Storage | undefined): void {
  try {
    storage?.removeItem(WAGMI_STORAGE_KEY);
  } catch {
    // Ignore: nothing to clean if storage is unavailable.
  }
}
