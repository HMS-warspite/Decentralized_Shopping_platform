/**
 * Relayer configuration.
 *
 * Everything is environment driven, with a single convenience fallback: when
 * `CORE_ADDRESS` / `VAULT_ADDRESS` are not supplied the service reads them (and
 * the ABIs) from `packages/shared-crypto/src/deployments.json`, which
 * `packages/contracts/scripts/deploy.ts` writes on every deployment. That keeps
 * local development a one-liner (`pnpm --filter @shadow-bazaar/relayer dev`)
 * while production can pin addresses explicitly.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Shape of the artifact written by `contracts/scripts/deploy.ts`. */
export interface DeploymentsFile {
  chainId: number;
  network: string;
  deployedAt?: string;
  deployer?: string;
  contracts: Record<string, string>;
  abi: { core: unknown[]; vault: unknown[] };
}

/** Fully resolved relayer settings. No field is optional at this point. */
export interface RelayerConfig {
  /** JSON-RPC endpoint of the chain the relayer broadcasts to. */
  rpcUrl: string;
  /** Hot wallet that pays gas for both relay paths. */
  relayerPrivateKey: string;
  /** ShadowBazaarCore address. */
  coreAddress: string;
  /** StealthEscrowVault address. */
  vaultAddress: string;
  /** HTTP port for the Express server. */
  port: number;
  /** Minimum `relayerFee` (wei) a stealth withdrawal must offer. */
  minRelayerFee: bigint;
  /** CORS allow-list; `*` by default because the frontend is served elsewhere. */
  corsOrigin: string;
  /** JSON body cap, e.g. `8mb` (must exceed the IPFS dev payload cap once base64-encoded). */
  bodyLimit: string;
  /** Rate limiting for `/api/*`. */
  rateLimit: {
    enabled: boolean;
    windowMs: number;
    max: number;
  };
  /** Local content-addressed store used as an offline IPFS stand-in. */
  ipfsDev: {
    dir: string;
    maxBytes: number;
  };
  /** Optional deployments snapshot used for addresses + ABIs. */
  deployments?: DeploymentsFile;
}

/** Raised when the environment cannot produce a usable configuration. */
export class RelayerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayerConfigError';
  }
}

const DEFAULT_PORT = 8787;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX = 120;
const DEFAULT_BODY_LIMIT = '8mb';
const DEFAULT_IPFS_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Locate `deployments.json`.
 *
 * The first candidate covers the normal layout (`packages/relayer/src` ->
 * `packages/shared-crypto/src`). The remaining ones make the service work when
 * it is started from the repository root or from a compiled `dist` folder.
 */
export function resolveDeploymentsPath(cwd: string = process.cwd()): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../../shared-crypto/src/deployments.json'),
    path.resolve(__dirname, '../../../packages/shared-crypto/src/deployments.json'),
    path.resolve(cwd, 'packages/shared-crypto/src/deployments.json'),
    path.resolve(cwd, '../shared-crypto/src/deployments.json'),
    path.resolve(cwd, 'shared-crypto/src/deployments.json'),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

/** Read + parse the deployments artifact, or `undefined` when absent. */
export function loadDeployments(cwd: string = process.cwd()): DeploymentsFile | undefined {
  const file = resolveDeploymentsPath(cwd);
  if (!file) return undefined;

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as DeploymentsFile;
    if (!parsed.contracts || !parsed.abi) return undefined;
    return parsed;
  } catch {
    // A corrupt artifact must not crash the service: the operator can still
    // provide both addresses and the ABIs will be loaded from the same file
    // later, or the request will fail loudly at contract-construction time.
    return undefined;
  }
}

function readInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RelayerConfigError(`expected a non-negative integer, received "${value}"`);
  }
  return parsed;
}

/**
 * Build the configuration from an environment bag.
 *
 * @param env Process environment (injectable for tests).
 * @param cwd Working directory used to resolve `deployments.json`.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): RelayerConfig {
  const deployments = loadDeployments(cwd);

  const relayerPrivateKey = env.RELAYER_PRIVATE_KEY?.trim() ?? '';
  if (!relayerPrivateKey) {
    throw new RelayerConfigError(
      'RELAYER_PRIVATE_KEY is required (a funded hot wallet that pays gas for relayed transactions)',
    );
  }

  const coreAddress = (env.CORE_ADDRESS?.trim() || deployments?.contracts.core || '').trim();
  const vaultAddress = (env.VAULT_ADDRESS?.trim() || deployments?.contracts.vault || '').trim();
  if (!coreAddress || !vaultAddress) {
    throw new RelayerConfigError(
      'CORE_ADDRESS and VAULT_ADDRESS are required when packages/shared-crypto/src/deployments.json is missing',
    );
  }

  let minRelayerFee = 0n;
  const rawFee = env.MIN_RELAYER_FEE?.trim();
  if (rawFee) {
    try {
      minRelayerFee = BigInt(rawFee);
    } catch {
      throw new RelayerConfigError(`MIN_RELAYER_FEE must be an integer in wei, received "${rawFee}"`);
    }
    if (minRelayerFee < 0n) {
      throw new RelayerConfigError('MIN_RELAYER_FEE cannot be negative');
    }
  }

  const rateLimitMax = readInt(env.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX);
  // `RATE_LIMIT_ENABLED=false` or `RATE_LIMIT_MAX=0` disables throttling, which
  // the integration suite needs: it fires a burst of concurrent relays on
  // purpose and must not be throttled into a false failure.
  const rateLimitEnabled = env.RATE_LIMIT_ENABLED !== 'false' && rateLimitMax > 0;

  return {
    rpcUrl: env.RPC_URL?.trim() || 'http://127.0.0.1:8545',
    relayerPrivateKey,
    coreAddress,
    vaultAddress,
    port: readInt(env.PORT, DEFAULT_PORT),
    minRelayerFee,
    corsOrigin: env.CORS_ORIGIN?.trim() || '*',
    bodyLimit: env.JSON_BODY_LIMIT?.trim() || DEFAULT_BODY_LIMIT,
    rateLimit: {
      enabled: rateLimitEnabled,
      windowMs: readInt(env.RATE_LIMIT_WINDOW_MS, DEFAULT_RATE_LIMIT_WINDOW_MS),
      max: rateLimitMax,
    },
    ipfsDev: {
      dir: env.IPFS_DEV_DIR?.trim() || path.resolve(cwd, '.relayer-ipfs'),
      maxBytes: readInt(env.IPFS_DEV_MAX_BYTES, DEFAULT_IPFS_MAX_BYTES),
    },
    deployments,
  };
}
