/// <reference types="vite/client" />

/**
 * Every knob the UI exposes. All are optional: without them the app talks to a
 * local Hardhat node and reads addresses from `shared-crypto/src/deployments.json`.
 */
interface ImportMetaEnv {
  /** `31337` (default) or `11155111`. */
  readonly VITE_CHAIN_ID?: string;
  /** Relayer base URL, default `http://127.0.0.1:8787`. */
  readonly VITE_RELAYER_URL?: string;
  /** When set, uploads go to Pinata instead of the relayer's offline store. */
  readonly VITE_PINATA_JWT?: string;
  /** Gateway used to read Pinata CIDs, default `https://gateway.pinata.cloud/ipfs`. */
  readonly VITE_IPFS_GATEWAY?: string;
  /** WalletConnect project id (RainbowKit needs one; any string works locally). */
  readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
  /** Overrides for the addresses baked into `deployments.json`. */
  readonly VITE_CORE_ADDRESS?: string;
  readonly VITE_VAULT_ADDRESS?: string;
  readonly VITE_TREE_ADDRESS?: string;
  readonly VITE_ENGINE_ADDRESS?: string;
  /** Per-chain RPC overrides. */
  readonly VITE_RPC_31337?: string;
  readonly VITE_RPC_11155111?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
