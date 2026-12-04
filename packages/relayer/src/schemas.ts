/**
 * Request validation schemas (Zod).
 *
 * The relayer is untrusted infrastructure that other people run, so the API is
 * deliberately strict: unknown keys are rejected (`.strict()`), numbers must
 * arrive as decimal strings (a JS `number` silently loses precision above
 * 2^53, which is well below the BN254 field size), and signatures must be
 * exactly 65 bytes.
 */

import { z } from 'zod';

/**
 * Canonical uint256 as a decimal string.
 *
 * `z.string()` first, then a BigInt range check: parsing straight into a number
 * would round `2^255` and produce a proof that can never verify.
 */
const uint256 = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/, 'must be a decimal integer string (no sign, no leading zeros)')
  .refine((value) => BigInt(value) < 1n << 256n, 'must fit in uint256');

/** 20-byte hex address. */
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address');

/** Groth16 G1 point (`uint256[2]`). */
const g1Point = z.tuple([uint256, uint256]);

/** Groth16 G2 point (`uint256[2][2]`), already in the swapped order the contract expects. */
const g2Point = z.tuple([g1Point, g1Point]);

/** Groth16 proof as produced by `toSolidityProof`. */
export const proofSchema = z
  .object({
    a: g1Point,
    b: g2Point,
    c: g1Point,
  })
  .strict();

/**
 * The five public signals of `AnonymousReview.circom`, in circuit order.
 * `rating` and `reviewCidHash` are repeated here so the relayer can compare
 * them with the caller-supplied body before spending a single wei of gas.
 */
export const publicSignalsSchema = z
  .object({
    root: uint256,
    nullifierHash: uint256,
    productId: uint256,
    rating: uint256,
    reviewCidHash: uint256,
  })
  .strict();

/** `POST /api/relay/zk-review`. */
export const zkReviewRequestSchema = z
  .object({
    proof: proofSchema,
    publicSignals: publicSignalsSchema,
    /** The review body; its keccak256 must equal `publicSignals.reviewCidHash`. */
    reviewCid: z.string().min(1).max(2048),
  })
  .strict();

/** `POST /api/relay/stealth-withdraw`. */
export const stealthWithdrawRequestSchema = z
  .object({
    stealthAddress: address,
    recipient: address,
    amount: uint256,
    relayerFee: uint256,
    nonce: uint256,
    deadline: uint256,
    /** 65-byte ECDSA signature over the EIP-712 `StealthWithdrawal` payload. */
    signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/, 'must be a 65-byte 0x-prefixed signature'),
  })
  .strict();

/** `POST /api/ipfs-dev` — either a JSON document or a base64 binary blob. */
export const ipfsDevRequestSchema = z
  .object({
    content: z.any().refine((value) => value !== undefined, 'content is required'),
    encoding: z.enum(['json', 'base64']).default('json'),
    contentType: z.string().min(1).max(120).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.encoding === 'base64' && typeof value.content !== 'string') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: 'base64 payloads must be sent as a string',
      });
    }
  });

export type ZkReviewRequest = z.infer<typeof zkReviewRequestSchema>;
export type StealthWithdrawRequest = z.infer<typeof stealthWithdrawRequestSchema>;
export type IpfsDevRequest = z.infer<typeof ipfsDevRequestSchema>;
