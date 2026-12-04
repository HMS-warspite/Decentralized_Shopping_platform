/**
 * Crypto worker.
 *
 * Everything expensive happens here so the UI thread never freezes:
 *   - `GENERATE_ZK_PROOF`            Poseidon tree rebuild + Groth16 proving
 *   - `BUILD_FAIRSWAP_BUNDLE`        chunking, Keccak-CTR encryption, BMT build
 *   - `VERIFY_FAIRSWAP_BUNDLE`       full decrypt + fraud localisation
 *   - `SCAN_STEALTH_ANNOUNCEMENTS`   EIP-5564 ECDH scan over every announcement
 *
 * The ZK job deliberately reads `LeafInserted` logs itself (plain `eth_getLogs`)
 * instead of receiving them: on a chain with thousands of leaves, decoding that
 * many logs on the UI thread is exactly the jank this worker exists to avoid.
 */

import {
  buildPoseidonTree,
  buildReviewWitnessAsync,
  computeCommitment,
  computeReviewCidHash,
  deriveSymmetricKey,
  encryptFile,
  generateReviewProof,
  scanWithStats,
  verifyDecryptedBMT,
} from '@shadow-bazaar/shared-crypto';
import { serializeEncNodes, deserializeEncNodes } from '@/lib/ciphertext';
import type {
  BuildBundlePayload,
  BuildBundleResult,
  ScanPayload,
  ScanResult,
  VerifyBundlePayload,
  VerifyBundleResult,
  WorkerRequest,
  WorkerResponse,
  ZkProofPayload,
  ZkProofResult,
} from './protocol';

/** Worker global, typed narrowly to avoid pulling in the WebWorker lib. */
const ctx = self as unknown as {
  postMessage: (message: WorkerResponse) => void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
};

/**
 * topic0 of `LeafInserted(uint256,uint256,uint256)`.
 *
 * Precomputed instead of imported: `ethers` is not a dependency of the frontend
 * (it would add ~200 kB to the worker bundle for one keccak call), and the value
 * is fixed by the event signature.
 */
const LEAF_INSERTED_TOPIC = '0xcb249c8292372bd11f567786635483fca9e635030baafca55ff1a8940141d221';

function report(id: string, phase: string, percent: number, detail?: string): void {
  ctx.postMessage({ id, kind: 'progress', progress: { phase, percent, detail } });
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** 32 random bytes without depending on Node's crypto module. */
function randomEntropy(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytes;
}

interface RawLog {
  blockNumber: string;
  logIndex: string;
  data: string;
}

/**
 * Read every `LeafInserted` leaf in insertion order.
 *
 * Sorting by (blockNumber, logIndex) is what makes the rebuilt tree match the
 * on-chain tree byte-for-byte; `eth_getLogs` returns them in that order in
 * practice, but relying on it would be a silent correctness bug on a reorg.
 */
async function fetchLeaves(rpcUrl: string, treeAddress: string, fromBlock = 0): Promise<bigint[]> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [
        {
          address: treeAddress,
          topics: [LEAF_INSERTED_TOPIC],
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: 'latest',
        },
      ],
    }),
  });

  const payload = (await response.json()) as { result?: RawLog[]; error?: { message: string } };
  if (payload.error) throw new Error(`eth_getLogs failed: ${payload.error.message}`);
  const logs = payload.result ?? [];

  return logs
    .slice()
    .sort((a, b) => {
      const blockDelta = Number(BigInt(a.blockNumber) - BigInt(b.blockNumber));
      return blockDelta !== 0 ? blockDelta : Number(BigInt(a.logIndex) - BigInt(b.logIndex));
    })
    .map((log) => BigInt(log.data));
}

async function generateZkProof(
  id: string,
  payload: ZkProofPayload,
): Promise<ZkProofResult> {
  const started = now();

  report(id, 'Reading tree leaves', 8, 'eth_getLogs · LeafInserted');
  const leaves = await fetchLeaves(payload.rpcUrl, payload.treeAddress, payload.fromBlock);
  if (leaves.length === 0) {
    throw new Error('the Poseidon tree is empty — buy something first so a commitment exists');
  }

  report(id, 'Locating commitment', 18, `${leaves.length} leaves`);
  const productId = BigInt(payload.productId);
  const commitment = await computeCommitment(BigInt(payload.secret), BigInt(payload.nullifier), productId);
  const leafIndex = leaves.findIndex((leaf) => leaf === commitment);
  if (leafIndex < 0) {
    throw new Error(
      'this receipt does not match any commitment in the tree — was it issued for a different product?',
    );
  }

  report(id, 'Building Poseidon path', 30, `leaf #${leafIndex}`);
  const tree = await buildPoseidonTree(leaves);
  const merkle = tree.getProof(leafIndex);

  report(id, 'Assembling witness', 42);
  const reviewCidHash = computeReviewCidHash(payload.reviewCid);
  const witness = await buildReviewWitnessAsync({
    root: merkle.root,
    productId,
    rating: payload.rating,
    reviewCidHash,
    secret: BigInt(payload.secret),
    nullifier: BigInt(payload.nullifier),
    pathElements: merkle.pathElements,
    pathIndices: merkle.pathIndices,
  });

  report(id, 'Generating Groth16 proof', 55, 'wasm + zkey · this is the slow part');
  const generated = await generateReviewProof(witness, {
    wasmPath: payload.wasmUrl,
    zkeyPath: payload.zkeyUrl,
  });

  report(id, 'Proof ready', 100, `${Math.round(now() - started)} ms`);
  return {
    proof: generated.solidityProof,
    publicSignals: {
      root: merkle.root.toString(),
      nullifierHash: witness.nullifierHash.toString(),
      productId: productId.toString(),
      rating: String(payload.rating),
      reviewCidHash: reviewCidHash.toString(),
    },
    leafIndex,
    leafCount: leaves.length,
    elapsedMs: Math.round(now() - started),
  };
}

function buildBundle(id: string, payload: BuildBundlePayload): BuildBundleResult {
  const started = now();

  report(id, 'Generating symmetric key', 10, 'keccak256(32 random bytes)');
  const key = deriveSymmetricKey(randomEntropy());

  report(id, 'Chunking + building plaintext BMT', 30, `${payload.fileBytes.byteLength} bytes`);
  const { plaintext, encrypted } = encryptFile(payload.fileBytes, key, {
    tamperIndex: payload.tamperIndex,
  });

  report(id, 'Keccak-CTR node encryption', 70, `${encrypted.encNodes.length - 1} nodes`);
  const ciphertext = serializeEncNodes(encrypted.encNodes);

  report(id, 'Ciphertext tree built', 100, `encRoot ${encrypted.encRoot.slice(0, 12)}…`);
  return {
    key,
    plainRoot: plaintext.plainRoot,
    encRoot: encrypted.encRoot,
    keyHash: encrypted.keyHash,
    depth: plaintext.depth,
    leafCount: plaintext.leafCount,
    fileLength: plaintext.fileLength,
    ciphertext,
    nodeCount: encrypted.encNodes.length,
    tamperedIndex: payload.tamperIndex,
    elapsedMs: Math.round(now() - started),
  };
}

function verifyBundle(id: string, payload: VerifyBundlePayload): VerifyBundleResult {
  const started = now();

  report(id, 'Reconstructing ciphertext nodes', 15, `${payload.nodeCount} nodes`);
  const encNodes = deserializeEncNodes(payload.ciphertext, payload.nodeCount);

  report(id, 'Decrypting + checking every node', 45);
  const verification = verifyDecryptedBMT(encNodes, payload.key, payload.plainRoot, {
    expectedEncRoot: payload.expectedEncRoot,
    expectedFileLength: payload.expectedFileLength,
  });

  if (verification.valid) {
    report(id, 'File recovered', 100, `${verification.fileBytes.byteLength} bytes`);
    return {
      valid: true,
      fileBytes: verification.fileBytes,
      plainNodes: verification.plainNodes,
      elapsedMs: Math.round(now() - started),
    };
  }

  report(id, `Fraud detected (${verification.fraudType})`, 100, verification.reason);
  return {
    valid: false,
    fraudType: verification.fraudType,
    reason: verification.reason,
    proof: verification.proof,
    elapsedMs: Math.round(now() - started),
  };
}

function scanAnnouncements(id: string, payload: ScanPayload): ScanResult {
  const started = now();

  report(id, 'Deriving shared secrets', 20, `${payload.announcements.length} announcements`);
  const { matches, stats } = scanWithStats(payload.pSpend, payload.pView, payload.announcements);

  report(id, 'Scan complete', 100, `${matches.length} owned · ${stats.skippedInvalid} malformed`);
  return { matches, stats, elapsedMs: Math.round(now() - started) };
}

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const { id, job } = event.data;

  const run = async (): Promise<unknown> => {
    switch (job.type) {
      case 'GENERATE_ZK_PROOF':
        return generateZkProof(id, job.payload);
      case 'BUILD_FAIRSWAP_BUNDLE':
        return buildBundle(id, job.payload);
      case 'VERIFY_FAIRSWAP_BUNDLE':
        return verifyBundle(id, job.payload);
      case 'SCAN_STEALTH_ANNOUNCEMENTS':
        return scanAnnouncements(id, job.payload);
      default: {
        // Exhaustiveness guard: adding a job type without a handler fails here.
        const unreachable: never = job;
        throw new Error(`unknown job ${JSON.stringify(unreachable)}`);
      }
    }
  };

  run()
    .then((result) => ctx.postMessage({ id, kind: 'result', result }))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ctx.postMessage({ id, kind: 'error', error: message });
    });
};
