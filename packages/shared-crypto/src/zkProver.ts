import { keccak256, toUtf8Bytes } from 'ethers';
import { REVIEW_PUBLIC_SIGNAL_ORDER, SNARK_SCALAR_FIELD } from './constants';
import { CryptoError } from './errors';
import { getPoseidon, PoseidonFn } from './poseidonTree';
import { assertFieldElement, bigIntToHex32, hexToBigInt, modField, randomScalar } from './utils';

/**
 * snarkjs is loaded on demand.
 *
 * A static `import * as snarkjs` makes every consumer carry ~1.5 MB of prover
 * code — including the frontend's main bundle, which only needs Poseidon to
 * build a commitment. The proving entry points are async anyway, so the import
 * lives inside them and Rollup can keep snarkjs in the worker chunk alone.
 */
type SnarkjsModule = typeof import('snarkjs');
let snarkjsModule: SnarkjsModule | undefined;

async function loadSnarkjs(): Promise<SnarkjsModule> {
  snarkjsModule ??= await import('snarkjs');
  return snarkjsModule;
}

/**
 * Groth16 witness assembly for `AnonymousReview.circom` (Phase 2).
 *
 * Public signal order is fixed by the circuit and MUST NOT change:
 *   [root, nullifierHash, productId, rating, reviewCidHash]
 */

export interface ReviewSecrets {
  secret: bigint;
  nullifier: bigint;
}

export interface ReviewWitness {
  root: bigint;
  nullifierHash: bigint;
  productId: bigint;
  rating: number;
  reviewCidHash: bigint;
  secret: bigint;
  nullifier: bigint;
  pathElements: bigint[];
  pathIndices: number[];
}

/** Circom-compatible (all-decimal-string) input object. */
export interface ReviewCircuitInput {
  root: string;
  nullifierHash: string;
  productId: string;
  rating: string;
  reviewCidHash: string;
  secret: string;
  nullifier: string;
  pathElements: string[];
  pathIndices: string[];
}

export interface Groth16Proof {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
  protocol?: string;
  curve?: string;
}

/** Solidity-shaped proof — note the swapped inner pairs of `b`. */
export interface SolidityProof {
  a: [string, string];
  b: [[string, string], [string, string]];
  c: [string, string];
}

export interface GeneratedReviewProof {
  proof: Groth16Proof;
  publicSignals: string[];
  solidityProof: SolidityProof;
  /** `abi.encode`-ready argument string from snarkjs, kept for convenience. */
  calldata: string;
}

export interface ReviewReceipt {
  version: 1;
  productId: string;
  seller: string;
  commitment: string;
  secret: string;
  nullifier: string;
  createdAt: number;
}

/** Two 248-bit secrets, as specified in whitepaper §3.3.1. */
export function generateReviewSecrets(): ReviewSecrets {
  return {
    secret: randomScalar(SNARK_SCALAR_FIELD, 31),
    nullifier: randomScalar(SNARK_SCALAR_FIELD, 31),
  };
}

/** `commitment = Poseidon(secret, nullifier, productId)`. */
export async function computeCommitment(
  secret: bigint,
  nullifier: bigint,
  productId: bigint,
  poseidon?: PoseidonFn,
): Promise<bigint> {
  const hasher = poseidon ?? (await getPoseidon());
  return hasher([secret, nullifier, productId]);
}

/** `nullifierHash = Poseidon(nullifier, productId)`. */
export async function computeNullifierHash(
  nullifier: bigint,
  productId: bigint,
  poseidon?: PoseidonFn,
): Promise<bigint> {
  const hasher = poseidon ?? (await getPoseidon());
  return hasher([nullifier, productId]);
}

/** `keccak256(utf8(cid)) % SNARK_SCALAR_FIELD` — binds the review content to the proof. */
export function computeReviewCidHash(cid: string): bigint {
  return modField(BigInt(keccak256(toUtf8Bytes(cid))));
}

/** Build a review receipt the buyer can export and later import on /zk-review. */
export async function buildReviewReceipt(params: {
  productId: bigint | string | number;
  seller: string;
  secret: bigint;
  nullifier: bigint;
}): Promise<ReviewReceipt> {
  const productId = BigInt(params.productId);
  const commitment = await computeCommitment(params.secret, params.nullifier, productId);
  return {
    version: 1,
    productId: productId.toString(),
    seller: params.seller,
    commitment: commitment.toString(),
    secret: params.secret.toString(),
    nullifier: params.nullifier.toString(),
    createdAt: Math.floor(Date.now() / 1000),
  };
}

/** Witness inputs the caller must supply; `nullifierHash` is derived, never guessed. */
export interface ReviewWitnessInput {
  root: bigint;
  productId: bigint;
  rating: number;
  reviewCidHash: bigint;
  secret: bigint;
  nullifier: bigint;
  pathElements: readonly bigint[];
  pathIndices: readonly number[];
}

/** Same as `ReviewWitnessInput` plus the already-computed public nullifier hash. */
export interface ReviewWitnessInputWithNullifier extends ReviewWitnessInput {
  nullifierHash: bigint;
}

/**
 * Assemble a Groth16 witness. `nullifierHash` is REQUIRED: an earlier version
 * defaulted it to `0n`, which produced witnesses that only failed much later,
 * inside the prover. Use `buildReviewWitnessAsync` to derive it from the
 * nullifier instead of passing it by hand.
 */
export function buildReviewWitness(params: ReviewWitnessInputWithNullifier): ReviewWitness {
  if (!Number.isInteger(params.rating) || params.rating < 1 || params.rating > 5) {
    throw new CryptoError('INVALID_ARGUMENT', `rating must be an integer in [1, 5], got ${params.rating}`);
  }
  if (params.pathElements.length !== params.pathIndices.length) {
    throw new CryptoError('INVALID_ARGUMENT', 'pathElements and pathIndices length mismatch');
  }
  if (params.pathElements.length !== 16) {
    throw new CryptoError(
      'INVALID_ARGUMENT',
      `expected 16 Merkle levels, received ${params.pathElements.length}`,
    );
  }
  for (const bit of params.pathIndices) {
    if (bit !== 0 && bit !== 1) {
      throw new CryptoError('INVALID_ARGUMENT', `pathIndices must be 0/1, got ${bit}`);
    }
  }
  for (const element of params.pathElements) {
    assertFieldElement(element, 'pathElement');
  }

  return {
    root: assertFieldElement(params.root, 'root'),
    nullifierHash: assertFieldElement(params.nullifierHash, 'nullifierHash'),
    productId: assertFieldElement(params.productId, 'productId'),
    rating: params.rating,
    reviewCidHash: assertFieldElement(params.reviewCidHash, 'reviewCidHash'),
    secret: assertFieldElement(params.secret, 'secret'),
    nullifier: assertFieldElement(params.nullifier, 'nullifier'),
    pathElements: [...params.pathElements],
    pathIndices: [...params.pathIndices],
  };
}

/** Recommended entry point: derives `nullifierHash = Poseidon(nullifier, productId)`. */
export async function buildReviewWitnessAsync(
  params: ReviewWitnessInput,
): Promise<ReviewWitness> {
  const nullifierHash = await computeNullifierHash(params.nullifier, params.productId);
  return buildReviewWitness({ ...params, nullifierHash });
}

export function toCircuitInput(witness: ReviewWitness): ReviewCircuitInput {
  return {
    root: witness.root.toString(),
    nullifierHash: witness.nullifierHash.toString(),
    productId: witness.productId.toString(),
    rating: witness.rating.toString(),
    reviewCidHash: witness.reviewCidHash.toString(),
    secret: witness.secret.toString(),
    nullifier: witness.nullifier.toString(),
    pathElements: witness.pathElements.map((value) => value.toString()),
    pathIndices: witness.pathIndices.map((value) => value.toString()),
  };
}

/**
 * Groth16 `pi_b` is `[[x0, x1], [y0, y1]]` in snarkjs but the EVM pairing
 * precompile expects `[[x1, x0], [y1, y0]]` (AGENTS.md §4.2).
 */
export function toSolidityProof(proof: Groth16Proof): SolidityProof {
  const isPair = (value: unknown): value is [string, string] =>
    Array.isArray(value) && value.length >= 2 && typeof value[0] === 'string';

  if (
    !proof ||
    !isPair(proof.pi_a) ||
    !isPair(proof.pi_c) ||
    !Array.isArray(proof.pi_b) ||
    proof.pi_b.length < 2 ||
    !isPair(proof.pi_b[0]) ||
    !isPair(proof.pi_b[1])
  ) {
    throw new CryptoError('INVALID_ARGUMENT', 'malformed Groth16 proof');
  }

  return {
    a: [proof.pi_a[0], proof.pi_a[1]],
    b: [
      [proof.pi_b[0][1], proof.pi_b[0][0]],
      [proof.pi_b[1][1], proof.pi_b[1][0]],
    ],
    c: [proof.pi_c[0], proof.pi_c[1]],
  };
}

/** Generate a proof in the browser/Node worker. Requires Phase 2 artifacts. */
export async function generateReviewProof(
  witness: ReviewWitness,
  artifacts: { wasmPath: string; zkeyPath: string },
): Promise<GeneratedReviewProof> {
  const input = toCircuitInput(witness);
  const snarkjs = await loadSnarkjs();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    input as unknown as Record<string, unknown>,
    artifacts.wasmPath,
    artifacts.zkeyPath,
  );

  const calldata = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals);

  return {
    proof: proof as Groth16Proof,
    publicSignals,
    solidityProof: toSolidityProof(proof as Groth16Proof),
    calldata,
  };
}

export async function verifyReviewProof(
  verificationKey: unknown,
  publicSignals: string[],
  proof: Groth16Proof,
): Promise<boolean> {
  const snarkjs = await loadSnarkjs();
  return snarkjs.groth16.verify(verificationKey, publicSignals, proof);
}

/** Decode `publicSignals` in the circuit's declared order. */
export function decodePublicSignals(publicSignals: readonly string[]): {
  root: bigint;
  nullifierHash: bigint;
  productId: bigint;
  rating: number;
  reviewCidHash: bigint;
} {
  if (publicSignals.length !== REVIEW_PUBLIC_SIGNAL_ORDER.length) {
    throw new CryptoError(
      'INVALID_ARGUMENT',
      `expected ${REVIEW_PUBLIC_SIGNAL_ORDER.length} public signals, received ${publicSignals.length}`,
    );
  }
  const [root, nullifierHash, productId, rating, reviewCidHash] = publicSignals;
  return {
    root: hexToBigInt(root),
    nullifierHash: hexToBigInt(nullifierHash),
    productId: hexToBigInt(productId),
    rating: Number(rating),
    reviewCidHash: hexToBigInt(reviewCidHash),
  };
}

/** bytes32 encoding for on-chain public signal arguments. */
export function encodePublicSignals(publicSignals: readonly string[]): {
  root: string;
  nullifierHash: string;
  productId: bigint;
  rating: number;
  reviewCidHash: string;
} {
  const decoded = decodePublicSignals(publicSignals);
  return {
    root: bigIntToHex32(decoded.root),
    nullifierHash: bigIntToHex32(decoded.nullifierHash),
    productId: decoded.productId,
    rating: decoded.rating,
    reviewCidHash: bigIntToHex32(decoded.reviewCidHash),
  };
}

/** Random 32-byte hex — used by the frontend to salt review uploads. */
export function randomHex32(): string {
  return bigIntToHex32(randomScalar(SNARK_SCALAR_FIELD));
}
