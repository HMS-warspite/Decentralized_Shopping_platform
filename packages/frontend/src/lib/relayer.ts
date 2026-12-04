/**
 * Relayer HTTP client.
 *
 * The wire format is the one `packages/relayer/src/schemas.ts` enforces, and the
 * important detail is that **every uint256 travels as a decimal string**. A JS
 * `number` silently rounds above 2^53 (far below the BN254 field), and a `0x`
 * hex string is rejected by the Zod schema. Keeping the conversion in one place
 * means no page can get it wrong.
 */

import { RELAYER_URL } from '@/config/chain';

/** Successful relay response. */
export interface RelayResult {
  txHash: string;
  blockNumber: number;
  gasUsed: string;
}

/** Error returned by the relayer (contract revert or infrastructure failure). */
export class RelayError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RelayError';
  }

  /** True when the contract rejected the request (as opposed to a 5xx outage). */
  get isContractRevert(): boolean {
    return this.status === 400;
  }
}

/** Groth16 proof in the `uint256[2]` / `uint256[2][2]` shape Solidity expects. */
export interface SolidityProofPayload {
  a: [string, string];
  b: [[string, string], [string, string]];
  c: [string, string];
}

/** The five public signals, in circuit order, as decimal strings. */
export interface PublicSignalsPayload {
  root: string;
  nullifierHash: string;
  productId: string;
  rating: string;
  reviewCidHash: string;
}

export interface ZkReviewPayload {
  proof: SolidityProofPayload;
  publicSignals: PublicSignalsPayload;
  reviewCid: string;
}

export interface StealthWithdrawPayload {
  stealthAddress: string;
  recipient: string;
  amount: string;
  relayerFee: string;
  nonce: string;
  deadline: string;
  signature: string;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${RELAYER_URL}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new RelayError(
      'RelayUnreachable',
      `cannot reach the relayer at ${RELAYER_URL} — is it running? (${String(error)})`,
      0,
    );
  }

  const text = await response.text();
  let parsed: unknown = undefined;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    const payload = parsed as { error?: string; message?: string } | undefined;
    throw new RelayError(
      payload?.error ?? `Http${response.status}`,
      payload?.message ?? text.slice(0, 300) ?? `relay failed with status ${response.status}`,
      response.status,
    );
  }

  return parsed as T;
}

/** Gasless anonymous review. */
export function relayZkReview(payload: ZkReviewPayload): Promise<RelayResult> {
  return post<RelayResult>('/api/relay/zk-review', payload);
}

/** Gasless EIP-712 stealth withdrawal. */
export function relayStealthWithdraw(payload: StealthWithdrawPayload): Promise<RelayResult> {
  return post<RelayResult>('/api/relay/stealth-withdraw', payload);
}

/** Health probe used by the header badge. */
export interface RelayerHealth {
  status: string;
  chainId: number;
  relayerAddress: string;
  relayerBalanceEth: string;
  coreAddress: string;
  vaultAddress: string;
}

export async function fetchRelayerHealth(): Promise<RelayerHealth> {
  const response = await fetch(`${RELAYER_URL}/api/health`);
  if (!response.ok) throw new RelayError('RelayUnhealthy', `health check failed (${response.status})`, response.status);
  return (await response.json()) as RelayerHealth;
}

/** Convenience: `bigint` -> decimal string, the only accepted encoding. */
export function u(value: bigint | number | string): string {
  return value.toString();
}
