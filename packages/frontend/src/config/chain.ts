/**
 * Chain + wallet configuration.
 *
 * Two networks are supported: Hardhat Localhost (31337, the default) and Sepolia
 * (11155111). The relayer and the read-only client both follow `VITE_CHAIN_ID`,
 * so switching networks is a single environment change.
 *
 * The wagmi config is built exactly ONCE per page lifetime, including across Vite
 * HMR updates. `getDefaultConfig` mints fresh connector uids on every call, so a
 * hot update that re-ran it would leave the persisted connection pointing at a
 * uid that no longer exists — the browser then holds a deserialised plain object
 * where a `Connector` is expected, and the first wallet call fails with
 * `connection.connector.getChainId is not a function`.
 */

import { getDefaultConfig } from '@rainbow-me/rainbowkit';
import { createPublicClient, http } from 'viem';
import { createStorage, type Config } from 'wagmi';
import { hardhat, sepolia } from 'wagmi/chains';

import {
  WAGMI_STORAGE_KEY,
  deserializeWagmiState,
  purgeInvalidSnapshot,
} from '@/lib/wagmiStorage';

export const HARDHAT_RPC = import.meta.env.VITE_RPC_31337 ?? 'http://127.0.0.1:8545';
export const SEPOLIA_RPC = import.meta.env.VITE_RPC_11155111 ?? 'https://rpc.sepolia.org';

export const TARGET_CHAIN_ID = Number(import.meta.env.VITE_CHAIN_ID ?? hardhat.id);
export const TARGET_CHAIN = TARGET_CHAIN_ID === sepolia.id ? sepolia : hardhat;

/** Relayer base URL (no trailing slash). */
export const RELAYER_URL = (import.meta.env.VITE_RELAYER_URL ?? 'http://127.0.0.1:8787').replace(
  /\/+$/,
  '',
);

/** JSON-RPC endpoint of the configured target chain. */
export const TARGET_RPC = TARGET_CHAIN_ID === sepolia.id ? SEPOLIA_RPC : HARDHAT_RPC;

/** Browser storage, or undefined during a test/SSR pass. */
function browserStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function buildConfig(): Config {
  const storage = browserStorage();

  // Drop a snapshot that cannot be hydrated before wagmi ever sees it.
  purgeInvalidSnapshot(storage);

  return getDefaultConfig({
    appName: 'ShadowBazaar',
    projectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID ?? 'shadowbazaar-local-dev',
    chains: [hardhat, sepolia],
    transports: {
      [hardhat.id]: http(HARDHAT_RPC),
      [sepolia.id]: http(SEPOLIA_RPC),
    },
    ssr: false,
    storage: createStorage({
      key: WAGMI_STORAGE_KEY,
      storage: storage ?? memoryStorage(),
      // A malformed snapshot deserialises to `undefined`, so wagmi starts clean
      // instead of rebuilding a half-initialised connection.
      deserialize: deserializeWagmiState,
    }),
  });
}

/** Fallback when localStorage is unavailable (private mode, blocked cookies). */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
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

/**
 * HMR-safe singleton.
 *
 * `import.meta.hot.data` survives module replacement, so a hot update reuses the
 * exact same config object (same connector uids, same storage key) instead of
 * minting a new one.
 */
type HotData = { wagmiConfig?: Config };
// Narrow cast: `import.meta.hot.data` is the HMR payload bag, typed loosely by Vite.
const hot = (import.meta as unknown as { hot?: { data: HotData } }).hot;

export const wagmiConfig: Config = hot?.data.wagmiConfig ?? buildConfig();

if (hot) hot.data.wagmiConfig = wagmiConfig;

/**
 * Read-only client used by the pages that must work with **no wallet at all**
 * (the anonymous review flow, the marketplace feed). Deliberately independent of
 * wagmi's connector state.
 */
export const publicClient = createPublicClient({
  chain: TARGET_CHAIN,
  transport: http(TARGET_CHAIN_ID === sepolia.id ? SEPOLIA_RPC : HARDHAT_RPC),
});

/** Human-readable network label for the header. */
export const NETWORK_LABEL = TARGET_CHAIN_ID === sepolia.id ? 'Sepolia' : 'Hardhat Localhost';
