/**
 * Contract addresses + ABIs.
 *
 * Single source of truth is `packages/shared-crypto/src/deployments.json`, which
 * `contracts/scripts/deploy.ts` rewrites on every deployment. `VITE_*` variables
 * override the addresses for a remote chain (e.g. Sepolia) without touching the
 * committed artifact.
 */

import deployments from '@deployments';
import type { Abi, Address } from 'viem';

interface DeploymentsFile {
  chainId: number;
  network: string;
  deployedAt?: string;
  deployer?: string;
  contracts: Record<string, string>;
  abi: { core: unknown[]; vault: unknown[] };
}

const file = deployments as unknown as DeploymentsFile;

/** The raw artifact, useful for showing "deployed at / by whom" in the UI. */
export const DEPLOYMENTS = file;

function asAddress(value: string | undefined, fallback: string, label: string): Address {
  const chosen = (value ?? fallback ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(chosen)) {
    throw new Error(
      `${label} is not a valid address ("${chosen}"). Run \`pnpm --filter @shadow-bazaar/contracts deploy\` ` +
        'or set the matching VITE_ variable.',
    );
  }
  return chosen as Address;
}

export const CORE_ADDRESS = asAddress(import.meta.env.VITE_CORE_ADDRESS, file.contracts.core, 'CORE_ADDRESS');
export const VAULT_ADDRESS = asAddress(
  import.meta.env.VITE_VAULT_ADDRESS,
  file.contracts.vault,
  'VAULT_ADDRESS',
);
/** Poseidon tree, needed to read `LeafInserted` when building a review witness. */
export const TREE_ADDRESS = asAddress(import.meta.env.VITE_TREE_ADDRESS, file.contracts.tree, 'TREE_ADDRESS');

/** Reputation engine, needed for the `R` / collateral badges. */
export const ENGINE_ADDRESS = asAddress(
  import.meta.env.VITE_ENGINE_ADDRESS,
  file.contracts.engine,
  'ENGINE_ADDRESS',
);

export const CORE_ABI = file.abi.core as unknown as Abi;
export const VAULT_ABI = file.abi.vault as unknown as Abi;

/**
 * Minimal tree ABI.
 *
 * `deployments.json` only ships the core + vault ABIs (those are what the
 * relayer needs), so the two members the UI touches are declared here.
 */
export const TREE_ABI = [
  {
    type: 'event',
    name: 'LeafInserted',
    inputs: [
      { name: 'leafIndex', type: 'uint256', indexed: true },
      { name: 'leaf', type: 'uint256', indexed: false },
      { name: 'root', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'function',
    name: 'getLastRoot',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const satisfies Abi;

/** Vault identity registry entry, as returned by the public getter. */
export const IDENTITY_FIELDS = ['encryptionPubKey', 'spendingPubKey', 'viewingPubKey'] as const;

/**
 * Minimal `ReputationEngine` ABI.
 *
 * `deployments.json` ships core + vault only, and the UI needs exactly two
 * view functions from the engine (the reputation score and the collateral ratio
 * that `calcCollateralBps` produces). Declaring them here keeps the artifact
 * small instead of inlining a whole contract ABI into the bundle.
 */
export const ENGINE_ABI = [
  {
    type: 'function',
    name: 'reputationScore',
    stateMutability: 'view',
    inputs: [{ name: 'seller', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'collateralBps',
    stateMutability: 'view',
    inputs: [{ name: 'seller', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'slashedCount',
    stateMutability: 'view',
    inputs: [{ name: 'seller', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const satisfies Abi;
