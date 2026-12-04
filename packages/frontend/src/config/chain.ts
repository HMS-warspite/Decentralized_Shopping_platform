/**
 * Chain + wallet configuration.
 *
 * Two networks are supported: Hardhat Localhost (31337, the default) and Sepolia
 * (11155111). The relayer and the read-only client both follow `VITE_CHAIN_ID`,
 * so switching networks is a single environment change.
 */

import { getDefaultConfig } from '@rainbow-me/rainbowkit';
import { createPublicClient, http } from 'viem';
import { hardhat, sepolia } from 'wagmi/chains';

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

/**
 * RainbowKit config.
 *
 * `projectId` is only used for WalletConnect; injected wallets (MetaMask,
 * Rabby, Brave) work with any non-empty string, which keeps local development
 * zero-config.
 */
export const wagmiConfig = getDefaultConfig({
  appName: 'ShadowBazaar',
  projectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID ?? 'shadowbazaar-local-dev',
  chains: [hardhat, sepolia],
  transports: {
    [hardhat.id]: http(HARDHAT_RPC),
    [sepolia.id]: http(SEPOLIA_RPC),
  },
  ssr: false,
});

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
