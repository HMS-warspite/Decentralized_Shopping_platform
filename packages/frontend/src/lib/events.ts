/**
 * Receipt log decoding.
 *
 * Reading `nextProductId()` / `nextOrderId()` *before* sending and assuming the
 * id is `next` is a race: another tab (or another user) can take that id between
 * the read and the mine. The id is in the event that the transaction itself
 * emitted, so decode it from the receipt — that value is true by construction.
 */

import { decodeEventLog, type Hex } from 'viem';

import { CORE_ABI } from '@/config/contracts';

/** Minimal shape of a receipt log. */
export interface ReceiptLog {
  data: Hex;
  topics: readonly Hex[];
}

interface DecodedLog {
  eventName: string;
  args: Record<string, unknown>;
}

/** Decode every log we recognise from the core ABI. */
function decodeCoreLogs(logs: readonly ReceiptLog[]): DecodedLog[] {
  const decoded: DecodedLog[] = [];

  for (const log of logs) {
    try {
      const event = decodeEventLog({
        abi: CORE_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      decoded.push({
        // `eventName` is optional in viem's union (anonymous events).
        eventName: String(event.eventName ?? ''),
        args: (event.args ?? {}) as unknown as Record<string, unknown>,
      });
    } catch {
      // Not a core event (or an anonymous one): skip.
    }
  }

  return decoded;
}

/** `ProductListed.productId` from a listing receipt. */
export function productIdFromReceipt(logs: readonly ReceiptLog[]): bigint | undefined {
  const event = decodeCoreLogs(logs).find((entry) => entry.eventName === 'ProductListed');
  const value = event?.args.productId;
  return typeof value === 'bigint' ? value : undefined;
}

/** `OrderCreated.orderId` from a checkout receipt. */
export function orderIdFromReceipt(logs: readonly ReceiptLog[]): bigint | undefined {
  const event = decodeCoreLogs(logs).find((entry) => entry.eventName === 'OrderCreated');
  const value = event?.args.orderId;
  return typeof value === 'bigint' ? value : undefined;
}
