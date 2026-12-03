import { describe, expect, it } from 'vitest';
import {
  buildReviewReceipt,
  buildReviewWitness,
  buildReviewWitnessAsync,
  computeCommitment,
  computeNullifierHash,
  computeReviewCidHash,
  decodePublicSignals,
  encodePublicSignals,
  generateReviewSecrets,
  getPoseidon,
  randomHex32,
  toCircuitInput,
  toSolidityProof,
  type Groth16Proof,
  type ReviewWitness,
} from '../src';
import { SNARK_SCALAR_FIELD } from '../src/constants';

const PATH_ELEMENTS = Array.from({ length: 16 }, (_, i) => BigInt(i + 1));
const PATH_INDICES = Array.from({ length: 16 }, (_, i) => i & 1);

const NULLIFIER_HASH = 333n;

function witnessInput() {
  return {
    root: 123456789n,
    productId: 7n,
    rating: 5,
    reviewCidHash: 987654321n,
    secret: 111n,
    nullifier: 222n,
    pathElements: PATH_ELEMENTS,
    pathIndices: PATH_INDICES,
  };
}

function witnessParams() {
  return { ...witnessInput(), nullifierHash: NULLIFIER_HASH };
}

describe('review secrets', () => {
  it('generates 248-bit secrets inside the field', () => {
    const { secret, nullifier } = generateReviewSecrets();

    expect(secret).toBeGreaterThan(0n);
    expect(secret).toBeLessThan(SNARK_SCALAR_FIELD);
    expect(nullifier).toBeGreaterThan(0n);
    expect(nullifier).toBeLessThan(SNARK_SCALAR_FIELD);
    expect(secret).not.toBe(nullifier);
    // 31 bytes of entropy => at most 248 bits
    expect(secret.toString(2).length).toBeLessThanOrEqual(248);
  });

  it('generates distinct secrets per call', () => {
    const a = generateReviewSecrets();
    const b = generateReviewSecrets();
    expect(a.secret).not.toBe(b.secret);
    expect(a.nullifier).not.toBe(b.nullifier);
  });
});

describe('commitment and nullifier hashes', () => {
  it('computes commitment = Poseidon(secret, nullifier, productId)', async () => {
    const poseidon = await getPoseidon();
    const commitment = await computeCommitment(111n, 222n, 7n);
    expect(commitment).toBe(poseidon([111n, 222n, 7n]));
  });

  it('computes nullifierHash = Poseidon(nullifier, productId)', async () => {
    const poseidon = await getPoseidon();
    const nullifierHash = await computeNullifierHash(222n, 7n);
    expect(nullifierHash).toBe(poseidon([222n, 7n]));
  });

  it('binds the commitment to the product id', async () => {
    const a = await computeCommitment(111n, 222n, 7n);
    const b = await computeCommitment(111n, 222n, 8n);
    expect(a).not.toBe(b);
  });

  it('hashes the review CID into the field', () => {
    const hash = computeReviewCidHash('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG');
    expect(hash).toBeGreaterThan(0n);
    expect(hash).toBeLessThan(SNARK_SCALAR_FIELD);
    expect(hash).toBe(computeReviewCidHash('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'));
    expect(hash).not.toBe(computeReviewCidHash('QmDifferentCid'));
  });
});

describe('witness assembly', () => {
  it('rejects out-of-range ratings before proving', () => {
    expect(() => buildReviewWitness({ ...witnessParams(), rating: 0 })).toThrow(/\[1, 5\]/);
    expect(() => buildReviewWitness({ ...witnessParams(), rating: 6 })).toThrow(/\[1, 5\]/);
    expect(() => buildReviewWitness({ ...witnessParams(), rating: 2.5 })).toThrow(/\[1, 5\]/);
  });

  it('requires exactly 16 Merkle levels', () => {
    expect(() =>
      buildReviewWitness({ ...witnessParams(), pathElements: [1n, 2n], pathIndices: [0, 1] }),
    ).toThrow(/expected 16 Merkle levels/);
  });

  it('requires binary path indices', () => {
    const pathIndices = [...PATH_INDICES];
    pathIndices[3] = 2;
    expect(() => buildReviewWitness({ ...witnessParams(), pathIndices })).toThrow(/must be 0\/1/);
  });

  it('rejects mismatched proof arrays', () => {
    expect(() =>
      buildReviewWitness({ ...witnessParams(), pathIndices: PATH_INDICES.slice(1) }),
    ).toThrow(/length mismatch/);
  });

  it('fills in the public nullifier hash asynchronously', async () => {
    const witness = await buildReviewWitnessAsync(witnessInput());
    expect(witness.nullifierHash).toBe(await computeNullifierHash(222n, 7n));
  });

  it('requires an explicit, in-range nullifier hash', () => {
    expect(() =>
      buildReviewWitness({ ...witnessParams(), nullifierHash: SNARK_SCALAR_FIELD }),
    ).toThrow(/nullifierHash is not a BN254 field element/);
    expect(() =>
      buildReviewWitness({ ...witnessParams(), nullifierHash: -1n }),
    ).toThrow(/nullifierHash is not a BN254 field element/);
  });

  it('rejects non-field roots and secrets instead of proving garbage', () => {
    expect(() => buildReviewWitness({ ...witnessParams(), root: SNARK_SCALAR_FIELD })).toThrow(
      /root is not a BN254 field element/,
    );
    expect(() => buildReviewWitness({ ...witnessParams(), secret: SNARK_SCALAR_FIELD })).toThrow(
      /secret is not a BN254 field element/,
    );
  });

  it('preserves a caller-supplied nullifier hash verbatim', () => {
    // Documents why the async helper is the safe path: this builder cannot
    // re-derive the hash, so a wrong value only surfaces inside the prover.
    const witness = buildReviewWitness({ ...witnessParams(), nullifierHash: 999n });
    expect(witness.nullifierHash).toBe(999n);
  });

  it('serialises every signal as a decimal string for circom', async () => {
    const witness: ReviewWitness = await buildReviewWitnessAsync(witnessParams());
    const input = toCircuitInput(witness);

    expect(input.rating).toBe('5');
    expect(input.productId).toBe('7');
    expect(input.pathElements).toHaveLength(16);
    expect(input.pathElements[0]).toBe('1');
    expect(input.pathIndices[1]).toBe('1');
    for (const value of Object.values(input)) {
      if (typeof value === 'string') expect(value).toMatch(/^\d+$/);
    }
  });
});

describe('Groth16 Solidity encoding', () => {
  const proof: Groth16Proof = {
    pi_a: ['0xa0', '0xa1', '0x1'],
    pi_b: [
      ['0xb00', '0xb01'],
      ['0xb10', '0xb11'],
    ],
    pi_c: ['0xc0', '0xc1', '0x1'],
    protocol: 'groth16',
    curve: 'bn128',
  };

  it('swaps the inner pairs of pi_b for the EVM pairing precompile', () => {
    const solidity = toSolidityProof(proof);

    expect(solidity.a).toEqual(['0xa0', '0xa1']);
    expect(solidity.c).toEqual(['0xc0', '0xc1']);
    // snarkjs [[x0,x1],[y0,y1]] => EVM [[x1,x0],[y1,y0]]
    expect(solidity.b).toEqual([
      ['0xb01', '0xb00'],
      ['0xb11', '0xb10'],
    ]);
  });

  it('rejects malformed proofs', () => {
    expect(() => toSolidityProof({ pi_a: [], pi_b: [], pi_c: [] })).toThrow(/malformed/);
  });

  it('decodes public signals in the circuit order', () => {
    const decoded = decodePublicSignals(['111', '222', '7', '5', '333']);
    expect(decoded).toEqual({
      root: 111n,
      nullifierHash: 222n,
      productId: 7n,
      rating: 5,
      reviewCidHash: 333n,
    });
  });

  it('rejects the wrong number of public signals', () => {
    expect(() => decodePublicSignals(['1', '2', '3'])).toThrow(/expected 5 public signals/);
  });

  it('encodes on-chain argument types', () => {
    const encoded = encodePublicSignals(['111', '222', '7', '5', '333']);
    expect(encoded.root).toBe(`0x${'0'.repeat(62)}6f`);
    expect(encoded.nullifierHash).toBe(`0x${'0'.repeat(62)}de`);
    expect(encoded.productId).toBe(7n);
    expect(encoded.rating).toBe(5);
    expect(encoded.reviewCidHash).toBe(`0x${'0'.repeat(61)}14d`);
  });
});

describe('review receipts', () => {
  it('recomputes the commitment from the exported secrets', async () => {
    const receipt = await buildReviewReceipt({
      productId: 7n,
      seller: `0x${'ab'.repeat(20)}`,
      secret: 111n,
      nullifier: 222n,
    });

    expect(receipt.version).toBe(1);
    expect(receipt.productId).toBe('7');
    expect(BigInt(receipt.commitment)).toBe(await computeCommitment(111n, 222n, 7n));
    expect(receipt.createdAt).toBeGreaterThan(0);
  });

  it('formats random hex as bytes32', () => {
    const hex = randomHex32();
    expect(hex).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hex).not.toBe(randomHex32());
  });
});
