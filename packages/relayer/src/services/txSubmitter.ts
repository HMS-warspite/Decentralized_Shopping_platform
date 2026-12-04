/**
 * Serialized transaction submitter.
 *
 * Why this exists: a relayer is a single hot wallet, so every relayed call
 * competes for the same nonce sequence. If two HTTP requests are in flight at
 * the same time and both ask the node for `getTransactionCount`, both receive
 * the SAME nonce and the second broadcast dies with `REPLACEMENT_UNDERPRICED`
 * (or the first dies later with `NONCE_EXPIRED`). Retrying is not enough — the
 * transactions can also be re-ordered, which would break the
 * "pre-flight then send" ordering guarantees.
 *
 * The fix is a promise-chain mutex: submissions are appended to a tail promise
 * and only start once the previous one has been mined (or has failed). The
 * nonce is then read with the `pending` tag immediately before broadcast, so it
 * always reflects our own in-flight state.
 */

import type { ContractTransactionResponse, Provider, Signer } from 'ethers';

/** Result returned to the HTTP layer after a relayed transaction is mined. */
export interface SubmittedTransaction {
  txHash: string;
  blockNumber: number;
  gasUsed: string;
  nonce: number;
}

/** How long to wait for a broadcast transaction to be mined. */
const RECEIPT_TIMEOUT_MS = 120_000;

export class TxSubmitter {
  private tail: Promise<unknown> = Promise.resolve();
  private queueDepth = 0;
  private completed = 0;
  /**
   * Locally tracked next nonce.
   *
   * Reading `getTransactionCount` before every broadcast is not sufficient:
   * ethers caches identical JSON-RPC requests for `cacheTimeout` (250 ms by
   * default), so two sends inside that window observe the SAME nonce and the
   * second one dies with `NONCE_EXPIRED` / `REPLACEMENT_UNDERPRICED`. On a
   * 12-second mainnet block that never shows up; on a local chain, or during a
   * burst, it is guaranteed. The counter is resynced from the chain whenever the
   * node reports something higher (relayer restart, external sender).
   */
  private nextNonce: number | undefined;

  constructor(
    private readonly signer: Signer,
    private readonly provider: Provider,
    /** Block confirmations to wait for (1 is enough for a local chain). */
    private readonly confirmations = 1,
  ) {}

  /** Number of jobs currently queued or running. */
  get pending(): number {
    return this.queueDepth;
  }

  /** Number of transactions successfully mined since start-up. */
  get submitted(): number {
    return this.completed;
  }

  /**
   * Append a job to the serial queue.
   *
   * The job runs regardless of whether the previous one resolved or rejected —
   * one bad relay must not wedge the queue forever.
   */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job, job);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Nonce for the next broadcast.
   *
   * The local counter is deliberately MONOTONIC between explicit resyncs:
   *
   *   - `undefined`            -> adopt the chain value (cold start / after a
   *                               failed broadcast, where we no longer know
   *                               whether the transaction reached the node);
   *   - `chainNonce > local`   -> someone else advanced the account (external
   *                               sender, previous process), so follow it;
   *   - `chainNonce === 0`     -> the chain was restarted (a `hardhat node`
   *                               restart resets every account to nonce 0),
   *                               so reset instead of wedging forever.
   *
   * Everything else keeps `nextNonce`. That last point matters on a load
   * balanced Sepolia RPC: the node we read from may be one block behind and
   * still report the nonce we just used. Blindly adopting it would replay a
   * burned nonce, so a merely-lower reading is ignored.
   */
  private async resolveNonce(): Promise<number> {
    const address = await this.signer.getAddress();
    const chainNonce = await this.provider.getTransactionCount(address, 'pending');

    if (this.nextNonce === undefined || chainNonce > this.nextNonce || chainNonce === 0) {
      this.nextNonce = chainNonce;
    }
    return this.nextNonce;
  }

  /**
   * Broadcast a transaction and wait for its receipt.
   *
   * @param build Receives the freshly allocated nonce and must return the
   *        broadcast transaction (usually `contract.method(..., { nonce })`).
   */
  async send(
    build: (nonce: number) => Promise<ContractTransactionResponse>,
  ): Promise<SubmittedTransaction> {
    this.queueDepth += 1;
    try {
      return await this.enqueue(async () => {
        const nonce = await this.resolveNonce();

        let response: ContractTransactionResponse;
        try {
          response = await build(nonce);
        } catch (error) {
          // Unknown whether the node saw it before failing (e.g. a timeout after
          // the payload was accepted). Drop the cached counter so the next job
          // re-reads the chain instead of reusing a possibly burned nonce.
          this.nextNonce = undefined;
          throw error;
        }
        this.nextNonce = nonce + 1;

        let receipt: Awaited<ReturnType<ContractTransactionResponse['wait']>>;
        try {
          receipt = await response.wait(this.confirmations, RECEIPT_TIMEOUT_MS);
        } catch (error) {
          // Reverted, replaced, dropped or timed out: the nonce is either burned
          // or the chain moved on without us. Resync rather than guess.
          this.nextNonce = undefined;
          throw error;
        }

        if (!receipt) {
          this.nextNonce = undefined;
          throw new Error(`transaction ${response.hash} was not mined within ${RECEIPT_TIMEOUT_MS}ms`);
        }

        this.completed += 1;
        return {
          txHash: receipt.hash,
          blockNumber: receipt.blockNumber,
          gasUsed: receipt.gasUsed.toString(),
          nonce,
        };
      });
    } finally {
      this.queueDepth -= 1;
    }
  }
}
