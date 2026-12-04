/**
 * Typed client for `crypto.worker.ts`.
 *
 * One worker instance is shared by the whole app: spawning a second one would
 * duplicate the snarkjs WASM heap (tens of MB) for no benefit. Requests are
 * multiplexed by id, and the returned promise rejects if the worker itself dies
 * (a WASM OOM kills the thread, not the page).
 */

import type { WorkerJob, WorkerResultMap, WorkerResponse } from '@/workers/protocol';

type ProgressHandler = (progress: { phase: string; percent: number; detail?: string }) => void;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onProgress?: ProgressHandler;
}

let worker: Worker | null = null;
const pending = new Map<string, Pending>();
let sequence = 0;

function ensureWorker(): Worker {
  if (worker) return worker;

  worker = new Worker(new URL('../workers/crypto.worker.ts', import.meta.url), {
    type: 'module',
    name: 'shadowbazaar-crypto',
  });

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const message = event.data;
    const entry = pending.get(message.id);
    if (!entry) return;

    if (message.kind === 'progress') {
      entry.onProgress?.(message.progress);
      return;
    }

    pending.delete(message.id);
    if (message.kind === 'result') entry.resolve(message.result);
    else entry.reject(new Error(message.error));
  };

  worker.onerror = (event) => {
    // A worker-level crash (WASM OOM) has no id to route, so fail everything.
    const error = new Error(`crypto worker crashed: ${event.message || 'unknown error'}`);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    worker?.terminate();
    worker = null;
  };

  return worker;
}

/** Run a job on the worker and await its typed result. */
export function runWorkerJob<T extends WorkerJob['type']>(
  type: T,
  payload: Extract<WorkerJob, { type: T }>['payload'],
  onProgress?: ProgressHandler,
): Promise<WorkerResultMap[T]> {
  const id = `job-${(sequence += 1)}`;
  const instance = ensureWorker();

  return new Promise<WorkerResultMap[T]>((resolve, reject) => {
    pending.set(id, {
      resolve: resolve as (value: unknown) => void,
      reject,
      onProgress,
    });

    const job = { type, payload } as WorkerJob;
    instance.postMessage({ id, job });
  });
}

/** Tear the worker down (used by the "reset" affordance in the inspector). */
export function disposeCryptoWorker(): void {
  worker?.terminate();
  worker = null;
  for (const entry of pending.values()) entry.reject(new Error('crypto worker disposed'));
  pending.clear();
}
