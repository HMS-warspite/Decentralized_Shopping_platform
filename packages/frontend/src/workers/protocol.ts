/**
 * Message contract between the UI thread and `crypto.worker.ts`.
 *
 * Kept in its own module so both sides import the same types — the worker is
 * bundled separately, and a drifting payload shape there is invisible until
 * runtime.
 */

import type {
  NodeFraudProof,
  RecoveredStealthKey,
  RootFraudProof,
  ScanStats,
  StealthAnnouncement,
} from '@shadow-bazaar/shared-crypto';

/** Phase of a long-running job, surfaced as a progress bar. */
export interface WorkerProgress {
  phase: string;
  detail?: string;
  percent: number;
}

// ---------------------------------------------------------------------------
// GENERATE_ZK_PROOF
// ---------------------------------------------------------------------------
export interface ZkProofPayload {
  /** JSON-RPC endpoint used to read `LeafInserted` logs. */
  rpcUrl: string;
  /** Poseidon tree address. */
  treeAddress: string;
  /** Circuit artifact URLs (absolute, served from `public/zk/`). */
  wasmUrl: string;
  zkeyUrl: string;
  productId: string;
  secret: string;
  nullifier: string;
  rating: number;
  reviewCid: string;
  /** Block to start scanning from (0 is fine on a local chain). */
  fromBlock?: number;
}

export interface ZkProofResult {
  /** Solidity-shaped proof (`uint256[2]` / `uint256[2][2]`). */
  proof: { a: [string, string]; b: [[string, string], [string, string]]; c: [string, string] };
  /** Decimal strings, in circuit order — ready for the relayer. */
  publicSignals: {
    root: string;
    nullifierHash: string;
    productId: string;
    rating: string;
    reviewCidHash: string;
  };
  leafIndex: number;
  leafCount: number;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// BUILD_FAIRSWAP_BUNDLE
// ---------------------------------------------------------------------------
export interface BuildBundlePayload {
  fileName: string;
  mimeType: string;
  fileBytes: Uint8Array;
  /** Demo switch: corrupt exactly this node so the buyer can catch it. */
  tamperIndex?: number;
}

export interface BuildBundleResult {
  /** Symmetric key (32-byte hex). Revealed on-chain at delivery time. */
  key: string;
  plainRoot: string;
  encRoot: string;
  keyHash: string;
  depth: number;
  leafCount: number;
  fileLength: number;
  /** Concatenated `encNodes` (2N × 32 bytes). */
  ciphertext: Uint8Array;
  nodeCount: number;
  tamperedIndex?: number;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// VERIFY_FAIRSWAP_BUNDLE
// ---------------------------------------------------------------------------
export interface VerifyBundlePayload {
  ciphertext: Uint8Array;
  key: string;
  plainRoot: string;
  nodeCount: number;
  expectedFileLength?: number;
  expectedEncRoot?: string;
}

export type VerifyBundleResult =
  | { valid: true; fileBytes: Uint8Array; plainNodes: string[]; elapsedMs: number }
  | {
      valid: false;
      fraudType: 'ROOT' | 'NODE';
      reason: string;
      proof: RootFraudProof | NodeFraudProof;
      elapsedMs: number;
    };

// ---------------------------------------------------------------------------
// SCAN_STEALTH_ANNOUNCEMENTS
// ---------------------------------------------------------------------------
export interface ScanPayload {
  pSpend: string;
  pView: string;
  announcements: StealthAnnouncement[];
}

export interface ScanResult {
  matches: RecoveredStealthKey[];
  stats: ScanStats;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------
export type WorkerJob =
  | { type: 'GENERATE_ZK_PROOF'; payload: ZkProofPayload }
  | { type: 'BUILD_FAIRSWAP_BUNDLE'; payload: BuildBundlePayload }
  | { type: 'VERIFY_FAIRSWAP_BUNDLE'; payload: VerifyBundlePayload }
  | { type: 'SCAN_STEALTH_ANNOUNCEMENTS'; payload: ScanPayload };

export interface WorkerRequest {
  id: string;
  job: WorkerJob;
}

export type WorkerResponse =
  | { id: string; kind: 'progress'; progress: WorkerProgress }
  | { id: string; kind: 'result'; result: unknown }
  | { id: string; kind: 'error'; error: string };

/** Map a job type to its result type (used by the typed client). */
export interface WorkerResultMap {
  GENERATE_ZK_PROOF: ZkProofResult;
  BUILD_FAIRSWAP_BUNDLE: BuildBundleResult;
  VERIFY_FAIRSWAP_BUNDLE: VerifyBundleResult;
  SCAN_STEALTH_ANNOUNCEMENTS: ScanResult;
}
