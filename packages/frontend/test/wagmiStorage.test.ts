/**
 * Persisted wagmi snapshot validation.
 *
 * Two things this must get right, both learned the hard way:
 *
 *  - `createStorage({ key })` writes `${key}.store` (persist `name: 'store'`), so
 *    purge/clear have to target the suffixed key, not the bare prefix.
 *  - `state.connections` is persisted as `{ __type: 'Map', value: [...] }` and is
 *    revived by wagmi's `deserialize` into a real `Map`. Validating with bare
 *    `JSON.parse` makes every legitimate snapshot look malformed, which logs the
 *    user out on every refresh.
 */

import { describe, expect, it } from 'vitest';
import { serialize as wagmiSerialize } from 'wagmi';

import {
  WAGMI_RECENT_CONNECTOR_ITEM,
  WAGMI_STORAGE_KEY,
  WAGMI_STORE_ITEM,
  checkSnapshot,
  clearSnapshot,
  deserializeWagmiState,
  isLiveConnector,
  parseSnapshot,
  purgeInvalidSnapshot,
} from '@/lib/wagmiStorage';

const ACCOUNT = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

/** The object wagmi actually persists (connections as a real Map). */
function persistedState() {
  return {
    state: {
      chainId: 31337,
      current: 'injected',
      connections: new Map([
        [
          'injected',
          {
            accounts: [ACCOUNT],
            chainId: 31337,
            connector: { id: 'injected', name: 'Injected', type: 'injected', uid: 'abc123' },
          },
        ],
      ]),
    },
    version: 2,
  };
}

/** Exactly what lands in localStorage (Map marker + JSON). */
function onDisk(): string {
  return wagmiSerialize(persistedState());
}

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

describe('storage keys', () => {
  it('targets the suffixed keys wagmi actually writes', () => {
    expect(WAGMI_STORE_ITEM).toBe(`${WAGMI_STORAGE_KEY}.store`);
    expect(WAGMI_RECENT_CONNECTOR_ITEM).toBe(`${WAGMI_STORAGE_KEY}.recentConnectorId`);
    expect(WAGMI_STORE_ITEM.endsWith('.store')).toBe(true);
  });
});

describe('parseSnapshot / deserializeWagmiState', () => {
  it('revives the Map marker instead of rejecting it', () => {
    const raw = onDisk();
    // Sanity: the wire format really is the marker, not a plain object.
    expect(raw).toContain('"__type":"Map"');

    const result = parseSnapshot(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.state.connections).toBeInstanceOf(Map);
      expect(result.value.state.current).toBe('injected');
    }
  });

  it('returns the revived value (with a real Map) to wagmi', () => {
    const value = deserializeWagmiState<ReturnType<typeof persistedState>>(onDisk());

    expect(value?.state.connections).toBeInstanceOf(Map);
    expect(value?.state.connections.get('injected')?.connector.uid).toBe('abc123');
  });

  it('still accepts a plain-object snapshot (older shapes / hand-written)', () => {
    const plain = {
      state: {
        chainId: 31337,
        current: 'injected',
        connections: {
          injected: {
            accounts: [ACCOUNT],
            connector: { id: 'injected', name: 'Injected', type: 'injected', uid: 'abc123' },
          },
        },
      },
      version: 1,
    };

    expect(checkSnapshot(plain).ok).toBe(true);
  });

  it('drops a connection whose connector has no uid (the crash shape)', () => {
    const broken = persistedState();
    // @ts-expect-error deliberately corrupting the shape
    delete broken.state.connections.get('injected').connector.uid;

    const result = checkSnapshot(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/connector\.uid/);
  });

  it('drops a current pointer that names a missing connection', () => {
    const broken = persistedState();
    broken.state.current = 'walletconnect';

    const result = checkSnapshot(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/unknown connection/);
  });

  it('drops malformed accounts and invalid JSON', () => {
    const badAccounts = persistedState();
    // @ts-expect-error deliberately corrupting the shape
    badAccounts.state.connections.get('injected').accounts = [42];
    expect(checkSnapshot(badAccounts).ok).toBe(false);

    expect(parseSnapshot('{not json').ok).toBe(false);
    expect(parseSnapshot(null).ok).toBe(false);
    expect(deserializeWagmiState('garbage')).toBeUndefined();
  });

  it('keeps an empty-but-valid snapshot (fresh install)', () => {
    const empty = wagmiSerialize({ state: { connections: new Map(), chainId: 31337 }, version: 2 });
    const value = deserializeWagmiState<{ state: { connections: Map<string, unknown> } }>(empty);
    expect(value?.state.connections.size).toBe(0);
  });
});

describe('purgeInvalidSnapshot', () => {
  it('leaves a healthy snapshot alone', () => {
    const storage = memoryStorage({ [WAGMI_STORE_ITEM]: onDisk() });

    expect(purgeInvalidSnapshot(storage)).toBe(false);
    expect(storage.getItem(WAGMI_STORE_ITEM)).not.toBeNull();
  });

  it('removes the .store and .recentConnectorId entries when unusable', () => {
    const storage = memoryStorage({
      // A connection with no connector: exactly the shape that cannot hydrate.
      [WAGMI_STORE_ITEM]: '{"state":{"connections":{"injected":{"accounts":[]}}},"version":2}',
      [WAGMI_RECENT_CONNECTOR_ITEM]: 'injected',
    });

    expect(purgeInvalidSnapshot(storage)).toBe(true);
    expect(storage.getItem(WAGMI_STORE_ITEM)).toBeNull();
    expect(storage.getItem(WAGMI_RECENT_CONNECTOR_ITEM)).toBeNull();
  });

  it('ignores a snapshot stored under the bare prefix (wrong key)', () => {
    // Only the suffixed key matters; the bare prefix is not what wagmi reads.
    const storage = memoryStorage({ [WAGMI_STORAGE_KEY]: 'garbage' });
    expect(purgeInvalidSnapshot(storage)).toBe(false);
  });

  it('is a no-op when storage is unavailable', () => {
    expect(purgeInvalidSnapshot(undefined)).toBe(false);
  });
});

describe('clearSnapshot', () => {
  it('removes both keys unconditionally', () => {
    const storage = memoryStorage({
      [WAGMI_STORE_ITEM]: onDisk(),
      [WAGMI_RECENT_CONNECTOR_ITEM]: 'injected',
    });

    clearSnapshot(storage);

    expect(storage.getItem(WAGMI_STORE_ITEM)).toBeNull();
    expect(storage.getItem(WAGMI_RECENT_CONNECTOR_ITEM)).toBeNull();
  });

  it('tolerates missing storage', () => {
    expect(() => clearSnapshot(undefined)).not.toThrow();
  });
});

describe('isLiveConnector', () => {
  it('distinguishes a Connector instance from deserialised data', () => {
    expect(isLiveConnector({ getChainId: () => 31337 })).toBe(true);
    expect(isLiveConnector({ id: 'injected', name: 'Injected', type: 'injected', uid: 'abc' })).toBe(
      false,
    );
    expect(isLiveConnector(undefined)).toBe(false);
    expect(isLiveConnector(null)).toBe(false);
  });
});
