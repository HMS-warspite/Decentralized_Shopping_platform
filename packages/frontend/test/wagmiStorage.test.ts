/**
 * Persisted wagmi snapshot validation.
 *
 * The failure this guards against is the one that produced
 * `connection.connector.getChainId is not a function`: wagmi stored a connection
 * whose `connector` is plain JSON, the config was rebuilt with different uids, and
 * the app ended up holding data where a live `Connector` was expected. A snapshot
 * that cannot be hydrated must be dropped before wagmi reads it.
 */

import { describe, expect, it } from 'vitest';

import {
  WAGMI_STORAGE_KEY,
  checkSnapshot,
  deserializeWagmiState,
  isLiveConnector,
  parseSnapshot,
  purgeInvalidSnapshot,
} from '@/lib/wagmiStorage';

/** A snapshot shaped exactly like the one wagmi writes. */
function validSnapshot() {
  return {
    state: {
      chainId: 31337,
      current: 'injected',
      connections: {
        injected: {
          accounts: ['0x90F79bf6EB2c4f870365E785982E1f101E93b906'],
          chainId: 31337,
          connector: { id: 'injected', name: 'Injected', type: 'injected', uid: 'abc123' },
        },
      },
    },
    version: 1,
  };
}

/** Minimal in-memory Storage. */
function memoryStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(seed));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, value),
  } as Storage;
}

describe('checkSnapshot', () => {
  it('accepts a well-formed snapshot', () => {
    const result = checkSnapshot(validSnapshot());
    expect(result.ok).toBe(true);
  });

  it('rejects a connector without a uid (the HMR / stale-store case)', () => {
    const broken = validSnapshot();
    // @ts-expect-error deliberately corrupting the shape
    delete broken.state.connections.injected.connector.uid;

    const result = checkSnapshot(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/connector\.uid/);
  });

  it('rejects a current pointer that names a missing connection', () => {
    const broken = validSnapshot();
    broken.state.current = 'walletconnect';

    const result = checkSnapshot(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/unknown connection/);
  });

  it('rejects non-string accounts and missing state', () => {
    const badAccounts = validSnapshot();
    // @ts-expect-error deliberately corrupting the shape
    badAccounts.state.connections.injected.accounts = [42];
    expect(checkSnapshot(badAccounts).ok).toBe(false);

    expect(checkSnapshot({ version: 1 }).ok).toBe(false);
    expect(checkSnapshot(null).ok).toBe(false);
    expect(checkSnapshot('nope').ok).toBe(false);
  });
});

describe('parseSnapshot', () => {
  it('returns a reason instead of throwing on invalid JSON', () => {
    const result = parseSnapshot('{not json');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('invalid JSON');
  });

  it('treats empty input as absent', () => {
    expect(parseSnapshot(null).ok).toBe(false);
    expect(parseSnapshot('').ok).toBe(false);
  });
});

describe('deserializeWagmiState', () => {
  it('passes valid state through', () => {
    const value = deserializeWagmiState<ReturnType<typeof validSnapshot>>(JSON.stringify(validSnapshot()));
    expect(value?.state.current).toBe('injected');
  });

  it('keeps an empty-but-valid snapshot (fresh install)', () => {
    const value = deserializeWagmiState<{ state: { connections: object } }>(
      '{"state":{"connections":{}},"version":1}',
    );
    expect(value?.state.connections).toEqual({});
  });

  it('returns undefined for a snapshot wagmi could not hydrate', () => {
    // A connection with no connector at all.
    expect(
      deserializeWagmiState('{"state":{"connections":{"injected":{"accounts":[]}}},"version":1}'),
    ).toBeUndefined();
    expect(deserializeWagmiState('garbage')).toBeUndefined();
  });
});

describe('purgeInvalidSnapshot', () => {
  it('removes only unusable snapshots', () => {
    const key = WAGMI_STORAGE_KEY;

    const good = memoryStorage({ [key]: JSON.stringify(validSnapshot()) });
    expect(purgeInvalidSnapshot(good)).toBe(false);
    expect(good.getItem(key)).not.toBeNull();

    const bad = memoryStorage({ [key]: '{"state":{},"version":1}' });
    expect(purgeInvalidSnapshot(bad)).toBe(true);
    expect(bad.getItem(key)).toBeNull();
  });

  it('is a no-op when storage is unavailable', () => {
    expect(purgeInvalidSnapshot(undefined)).toBe(false);
  });
});

describe('isLiveConnector', () => {
  it('distinguishes a Connector instance from deserialised data', () => {
    expect(isLiveConnector({ getChainId: () => 31337 })).toBe(true);
    // Exactly the persisted shape: id/name/type/uid, no methods.
    expect(isLiveConnector({ id: 'injected', name: 'Injected', type: 'injected', uid: 'abc' })).toBe(
      false,
    );
    expect(isLiveConnector(undefined)).toBe(false);
    expect(isLiveConnector(null)).toBe(false);
  });
});
