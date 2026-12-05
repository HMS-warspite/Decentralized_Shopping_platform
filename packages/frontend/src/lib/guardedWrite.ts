/**
 * Guarded contract write.
 *
 * Every order action needs the same two things: a *live* connector (a stale one
 * makes wagmi throw `connection.connector.getChainId is not a function`), and that
 * connector passed explicitly so the call cannot fall back to a broken session.
 *
 * Extracted as a pure factory so it can be unit-tested without React — and so the
 * one mistake that must never happen again is testable: the wrapper calling
 * **itself** instead of the injected `writeContract`. Because of the preceding
 * `await`, self-recursion is not a stack overflow but an endless microtask chain
 * that allocates promises until the tab dies with `Out of Memory`.
 */

import type { Connector } from 'wagmi';

/** Message shown when the wallet session has to be re-established. */
export const WALLET_LOST_MESSAGE = '钱包连接状态已失效，请重新点击右上角 Connect Wallet';

export type WriteArgs = Record<string, unknown>;
export type WriteFn = (args: WriteArgs) => Promise<`0x${string}`>;

export interface GuardedWriteDeps {
  /** Resolve a live connector, or `undefined` after cleaning up a broken one. */
  ensure: () => Promise<Connector | undefined>;
  /** The real wagmi mutation (never the wrapper this factory returns). */
  writeContract: WriteFn;
}

/**
 * Build a `write` that ensures a connector and forwards to `writeContract`.
 *
 * The body must call `writeContract` — the injected dependency — and never the
 * function being returned.
 */
export function createGuardedWrite({ ensure, writeContract }: GuardedWriteDeps): WriteFn {
  return async (args: WriteArgs): Promise<`0x${string}`> => {
    const connector = await ensure();
    if (!connector) throw new Error(WALLET_LOST_MESSAGE);

    return writeContract({ ...args, connector });
  };
}
