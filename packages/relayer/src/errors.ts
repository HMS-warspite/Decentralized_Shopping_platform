/**
 * Revert-data decoding.
 *
 * The whole point of the relayer's pre-flight is that a bad request never
 * reaches the mempool. To make that useful to a client, the `staticCall`
 * failure has to be turned back into the custom error the contract raised
 * (`InvalidZKProof`, `NullifierAlreadyUsed`, ...) instead of a generic 500.
 *
 * ethers v6 buries the raw revert payload at different depths depending on the
 * failure mode (direct revert, wrapped estimateGas failure, nested provider
 * error), so the extractor walks the error graph instead of guessing a path.
 */

import { Interface, isHexString } from 'ethers';

/** A decoded custom error, ready to be returned to the client. */
export interface DecodedRevert {
  /** Solidity error name, e.g. `InvalidZKProof`. */
  name: string;
  /** Decoded arguments (usually empty for our errors). */
  args: readonly unknown[];
  /** Human-readable one-liner for logs. */
  message: string;
  /**
   * True only when the payload really was a decoded Solidity revert.
   *
   * This drives the HTTP status: a contract revert means "your request is
   * invalid" (400, the caller's fault), while a missing payload means the node
   * went away, the RPC timed out, or the relayer wallet ran out of gas —
   * infrastructure failures (503) the caller may simply retry. Collapsing both
   * into 400 would make clients throw away perfectly valid proofs.
   */
  isContractRevert: boolean;
}

const PANIC_SELECTOR = '0x4e487b71';
const ERROR_STRING_SELECTOR = '0x08c379a0';

function looksLikeRevertData(value: unknown): value is string {
  return typeof value === 'string' && isHexString(value) && value.length >= 10;
}

/**
 * Depth-first search for the first hex blob that could be revert data.
 *
 * @param error Anything thrown by ethers (Error, CALL_EXCEPTION, provider payload).
 * @returns The raw `0x…` revert payload, or `undefined` when none is present.
 */
export function extractRevertData(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === null || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);

    const record = current as Record<string, unknown>;
    // `data` is the documented slot; the others appear when the provider wraps
    // the failure (`info.error.data`, `error.data`, `body.error.data`, ...).
    for (const key of ['data', 'return', 'revert', 'error', 'info', 'body', 'cause']) {
      const value = record[key];
      if (looksLikeRevertData(value)) return value;
      if (value !== null && typeof value === 'object') queue.push(value);
    }
  }

  return undefined;
}

/**
 * Decode a revert payload against one or more contract interfaces.
 *
 * @param data Raw revert data.
 * @param interfaces Candidate ABIs (core first, then vault).
 */
export function decodeRevertData(
  data: string,
  interfaces: readonly Interface[],
): DecodedRevert | undefined {
  for (const iface of interfaces) {
    try {
      const parsed = iface.parseError(data);
      if (parsed) {
        return {
          name: parsed.name,
          args: parsed.args,
          message: `${parsed.name}(${parsed.args.map((arg) => String(arg)).join(', ')})`,
          isContractRevert: true,
        };
      }
    } catch {
      // Not this ABI; keep looking.
    }
  }

  // Built-ins that every contract can raise.
  if (data.startsWith(ERROR_STRING_SELECTOR)) {
    try {
      const [reason] = new Interface(['error Error(string)']).parseError(data)!.args;
      return { name: 'Error', args: [reason], message: String(reason), isContractRevert: true };
    } catch {
      return {
        name: 'Error',
        args: [],
        message: 'reverted with a reason string',
        isContractRevert: true,
      };
    }
  }
  if (data.startsWith(PANIC_SELECTOR)) {
    return {
      name: 'Panic',
      args: [],
      message: 'Solidity panic (arithmetic or assertion failure)',
      isContractRevert: true,
    };
  }

  return undefined;
}

/**
 * One-shot helper: extract + decode, with a stable fallback.
 *
 * @param error The thrown value.
 * @param interfaces ABIs to try.
 * @param fallback Name to report when the payload carries no known selector.
 */
export function decodeContractError(
  error: unknown,
  interfaces: readonly Interface[],
  fallback = 'RelayPreflightFailed',
): DecodedRevert {
  const data = extractRevertData(error);
  if (data) {
    const decoded = decodeRevertData(data, interfaces);
    if (decoded) return decoded;
    // Revert data we cannot attribute to either ABI: treat it as an
    // infrastructure failure rather than blaming the caller.
    return {
      name: fallback,
      args: [],
      message: `unrecognised revert data ${data.slice(0, 10)}…`,
      isContractRevert: false,
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return { name: fallback, args: [], message, isContractRevert: false };
}

/** True when the error is ethers' "relayer cannot pay for gas" signal. */
export function isInsufficientFunds(error: unknown): boolean {
  const record = error as { code?: string; shortMessage?: string; message?: string } | null;
  if (!record) return false;
  if (record.code === 'INSUFFICIENT_FUNDS') return true;
  return /insufficient funds/i.test(record.shortMessage ?? record.message ?? '');
}
