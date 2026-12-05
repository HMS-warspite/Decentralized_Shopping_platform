/**
 * `/zk-review` — anonymous review with **no wallet at all**.
 *
 * The reviewer proves membership in the commitment tree, binds the review body
 * to the proof via `reviewCidHash`, and hands the proof to the relayer, which
 * pays the gas. Nothing in this page reads a wallet: the only identity is the
 * receipt JSON the buyer downloaded at checkout.
 *
 * The "replay attack" button resubmits the exact same payload to demonstrate the
 * `NullifierAlreadyUsed` guard — one purchase, one review, forever.
 */

import { useCallback, useState } from 'react';
import { computeCommitment, type ReviewReceipt } from '@shadow-bazaar/shared-crypto';

import { TARGET_CHAIN_ID, TARGET_RPC } from '@/config/chain';
import { RATINGS, ZK_WASM_URL, ZK_ZKEY_URL } from '@/config/constants';
import { TREE_ADDRESS } from '@/config/contracts';
import { Button, Field, Note, Panel, Pill, ProgressBar, SectionTitle, Stat } from '@/components/ui';
import { RelayError, relayZkReview, type ZkReviewPayload } from '@/lib/relayer';
import { formatDuration } from '@/lib/format';
import { pushInspection } from '@/store/inspector';
import { uploadJson } from '@/services/ipfsService';
import { runWorkerJob } from '@/services/workerClient';
import type { WorkerProgress } from '@/workers/protocol';

interface ParsedReceipt extends ReviewReceipt {
  fileName: string;
}

const MAX_REVIEW_CHARS = 400;

export function AnonymousReviewPage() {
  const [receipt, setReceipt] = useState<ParsedReceipt | undefined>();
  const [rating, setRating] = useState(5);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState<'prove' | 'relay' | 'replay' | undefined>();
  const [progress, setProgress] = useState<WorkerProgress | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [txHash, setTxHash] = useState<string | undefined>();
  const [replayResult, setReplayResult] = useState<string | undefined>();
  const [payload, setPayload] = useState<ZkReviewPayload | undefined>();
  const [elapsed, setElapsed] = useState<number | undefined>();
  const [publishedCid, setPublishedCid] = useState<string | undefined>();
  const [dragging, setDragging] = useState(false);

  const loadReceipt = useCallback(async (text: string, fileName = 'receipt.json') => {
    setError(undefined);
    setTxHash(undefined);
    setPayload(undefined);
    setReplayResult(undefined);
    setPublishedCid(undefined);

    try {
      const parsed = JSON.parse(text) as Partial<ReviewReceipt>;
      if (
        !parsed.productId ||
        !parsed.secret ||
        !parsed.nullifier ||
        typeof parsed.version !== 'number'
      ) {
        throw new Error('not a ShadowBazaar review receipt');
      }

      // Integrity: the receipt must commit to the same leaf the chain holds.
      const expected = await computeCommitment(
        BigInt(parsed.secret),
        BigInt(parsed.nullifier),
        BigInt(parsed.productId),
      );
      if (parsed.commitment && expected.toString() !== parsed.commitment) {
        throw new Error('receipt is corrupt: commitment does not match its own secrets');
      }

      setReceipt({
        version: 1,
        productId: parsed.productId,
        seller: parsed.seller ?? '0x',
        commitment: expected.toString(),
        secret: parsed.secret,
        nullifier: parsed.nullifier,
        createdAt: parsed.createdAt ?? 0,
        fileName,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'cannot parse receipt');
    }
  }, []);

  const onFile = useCallback(
    async (file: File) => {
      await loadReceipt(await file.text(), file.name);
    },
    [loadReceipt],
  );

  const prove = useCallback(async () => {
    if (!receipt) {
      setError('import a receipt first');
      return;
    }
    if (!body.trim()) {
      setError('write the review text — it is hashed into reviewCidHash');
      return;
    }

    setBusy('prove');
    setError(undefined);
    setTxHash(undefined);
    setReplayResult(undefined);

    try {
      // The body goes to content-addressed storage first; only its CID is hashed
      // into the proof. That keeps long reviews off-chain and still binds the
      // exact text: swap the CID and `reviewCidHash` no longer matches.
      setProgress({ phase: 'Publishing review body', percent: 4, detail: 'POST /api/ipfs-dev' });
      const bodyRef = await uploadJson({ comment: body, createdAt: Math.floor(Date.now() / 1000) });
      const reviewCid = bodyRef.cid;
      setPublishedCid(reviewCid);

      const result = await runWorkerJob(
        'GENERATE_ZK_PROOF',
        {
          rpcUrl: TARGET_RPC,
          treeAddress: TREE_ADDRESS,
          wasmUrl: new URL(ZK_WASM_URL, window.location.origin).href,
          zkeyUrl: new URL(ZK_ZKEY_URL, window.location.origin).href,
          productId: receipt.productId,
          secret: receipt.secret,
          nullifier: receipt.nullifier,
          rating,
          reviewCid,
        },
        setProgress,
      );

      setElapsed(result.elapsedMs);

      const nextPayload: ZkReviewPayload = {
        proof: result.proof,
        publicSignals: result.publicSignals,
        reviewCid,
      };
      setPayload(nextPayload);

      pushInspection('groth16', 'Groth16 proof generated', {
        circuit: 'AnonymousReview.circom (depth 16)',
        publicSignals: result.publicSignals,
        proof: result.proof,
        leafIndex: result.leafIndex,
        leafCount: result.leafCount,
        provingTimeMs: result.elapsedMs,
        note: 'witness never leaves this tab; only the proof is relayed',
      });

      setBusy('relay');
      const relayed = await relayZkReview(nextPayload);
      setTxHash(relayed.txHash);

      pushInspection('relay', 'Review relayed gaslessly', {
        ...relayed,
        relayerPaid: true,
        reviewerBalance: '0 ETH',
      });
    } catch (cause) {
      if (cause instanceof RelayError) {
        setError(`${cause.code}: ${cause.message}`);
        pushInspection('relay', `Relay rejected (${cause.code})`, {
          status: cause.status,
          message: cause.message,
        });
      } else {
        setError(cause instanceof Error ? cause.message : 'proof generation failed');
      }
    } finally {
      setBusy(undefined);
      setProgress(undefined);
    }
  }, [body, rating, receipt]);

  const replay = useCallback(async () => {
    if (!payload) return;

    setBusy('replay');
    setReplayResult(undefined);
    try {
      await relayZkReview(payload);
      setReplayResult('unexpected: the relayer accepted a duplicate');
    } catch (cause) {
      const code = cause instanceof RelayError ? cause.code : 'Unknown';
      setReplayResult(
        code === 'NullifierAlreadyUsed'
          ? 'NullifierAlreadyUsed — the duplicate was rejected before broadcast, zero gas spent.'
          : `${code}: ${cause instanceof Error ? cause.message : 'rejected'}`,
      );
      pushInspection('relay', 'Replay attempt blocked', {
        error: code,
        note: 'staticCall caught it; nothing was broadcast',
      });
    } finally {
      setBusy(undefined);
    }
  }, [payload]);

  return (
    <div className="space-y-5">
      <Panel className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex items-center gap-3">
          <Pill tone="good">Wallet Disconnected</Pill>
          <Pill tone="accent">0 ETH Required</Pill>
          <span className="font-mono text-[11px] text-mist-500">
            chain {TARGET_CHAIN_ID} · the relayer pays the gas
          </span>
        </div>
        <span className="font-mono text-[11px] text-mist-700">
          proof generated in this browser · nothing about you is sent to a server
        </span>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-[1.25fr_1fr]">
        <div className="space-y-4">
          <Panel className="p-5">
            <SectionTitle title="1 · Review receipt" hint="The JSON you downloaded at checkout." />

            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                const file = event.dataTransfer.files?.[0];
                if (file) void onFile(file);
              }}
              className={
                dragging
                  ? 'rounded-xl border-2 border-dashed border-cyan-400/60 bg-cyan-400/5 px-5 py-8 text-center'
                  : 'rounded-xl border-2 border-dashed border-ink-600 px-5 py-8 text-center'
              }
            >
              <input
                type="file"
                accept="application/json,.json"
                id="receipt-input"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void onFile(file);
                }}
              />
              <label htmlFor="receipt-input" className="cursor-pointer">
                <p className="text-sm text-mist-200">Drop the receipt JSON here</p>
                <p className="mt-1 font-mono text-[11px] text-mist-700">
                  or click to pick · review-receipt-&lt;productId&gt;.json
                </p>
              </label>
            </div>

            {receipt ? (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <Stat label="file" value={receipt.fileName} />
                <Stat label="product" value={`#${receipt.productId}`} />
                <Stat label="commitment" value={<span className="text-[11px]">{receipt.commitment.slice(0, 22)}…</span>} />
                <Stat label="seller" value={<span className="text-[11px]">{receipt.seller.slice(0, 12)}…</span>} />
              </div>
            ) : null}

            <details className="mt-3">
              <summary className="cursor-pointer text-[11px] text-mist-500 hover:text-mist-300">
                paste JSON instead
              </summary>
              <textarea
                className="input mt-2 min-h-[110px] font-mono text-[11px]"
                placeholder='{"version":1,"productId":"0",…}'
                onChange={(event) => {
                  if (event.target.value.trim().startsWith('{')) void loadReceipt(event.target.value);
                }}
              />
            </details>
          </Panel>

          <Panel className="p-5">
            <SectionTitle
              title="2 · Your review"
              hint="The text is hashed into reviewCidHash and bound to the proof — the relayer cannot swap it."
            />

            <div className="mb-3 flex items-center gap-1.5">
              {RATINGS.map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setRating(value)}
                  className={
                    value <= rating
                      ? 'text-2xl leading-none text-amber-300 transition-transform hover:scale-110'
                      : 'text-2xl leading-none text-ink-600 transition-transform hover:scale-110'
                  }
                  aria-label={`${value} stars`}
                >
                  ★
                </button>
              ))}
              <span className="ml-2 font-mono text-[11px] text-mist-500">{rating}/5</span>
            </div>

            <Field label="Review" hint={`${body.length}/${MAX_REVIEW_CHARS} characters · stored on-chain, so keep it short`}>
              <textarea
                className="input min-h-[96px]"
                maxLength={MAX_REVIEW_CHARS}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                placeholder="Exactly what you would say if your name were not attached."
              />
            </Field>

            {publishedCid ? (
              <p className="mt-2 break-all font-mono text-[10px] text-mist-700">
                review body → {publishedCid} · reviewCidHash = keccak256(cid) mod p
              </p>
            ) : null}

            {progress ? (
              <div className="mt-4">
                <ProgressBar percent={progress.percent} phase={progress.phase} detail={progress.detail} />
              </div>
            ) : null}

            {error ? (
              <div className="mt-3">
                <Note tone="bad">{error}</Note>
              </div>
            ) : null}

            {txHash ? (
              <div className="mt-3 space-y-2">
                <Note tone="good" title="Review anchored anonymously">
                  <span className="font-mono break-all text-[11px]">{txHash}</span>
                </Note>
                <Button variant="ghost" onClick={() => void replay()} loading={busy === 'replay'}>
                  Replay attack test
                </Button>
                {replayResult ? <Note tone="warn">{replayResult}</Note> : null}
              </div>
            ) : null}

            <Button
              variant="primary"
              className="mt-4 w-full"
              onClick={() => void prove()}
              loading={busy === 'prove' || busy === 'relay'}
              disabled={!receipt || !body.trim()}
            >
              {busy === 'prove' ? 'Generating proof…' : busy === 'relay' ? 'Relaying…' : 'Generate proof & submit'}
            </Button>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel className="p-5">
            <SectionTitle title="What is proven" hint="Nothing about your identity is in the proof." />
            <ul className="space-y-2 text-[12px] leading-relaxed text-mist-500">
              <li>
                <span className="font-mono text-mist-300">commitment ∈ tree</span> — you hold the
                pre-image of a leaf that was inserted when an order settled.
              </li>
              <li>
                <span className="font-mono text-mist-300">rating ∈ [1,5]</span> — enforced by
                comparators inside the circuit, not by the contract alone.
              </li>
              <li>
                <span className="font-mono text-mist-300">nullifier = Poseidon(nullifier, productId)</span>{' '}
                — one review per purchase, unlinkable across products.
              </li>
              <li>
                <span className="font-mono text-mist-300">reviewCidHash</span> — binds this exact text
                to the proof, so a relayer cannot rewrite it.
              </li>
            </ul>
          </Panel>

          <Panel className="p-5">
            <SectionTitle title="Proof pipeline" />
            <div className="space-y-1.5 font-mono text-[11px] text-mist-500">
              <div>1. eth_getLogs → LeafInserted (in the worker)</div>
              <div>2. rebuild depth-16 Poseidon tree</div>
              <div>3. locate your commitment → merkle path</div>
              <div>4. assemble witness (248-bit secrets)</div>
              <div>5. Groth16 fullProve (wasm + zkey)</div>
              <div>6. POST /api/relay/zk-review</div>
              <div>7. relayer staticCall → broadcast</div>
            </div>
            {elapsed !== undefined ? (
              <p className="mt-3 font-mono text-[10px] text-mist-700">
                last proof: {formatDuration(Math.round(elapsed / 1000))} ({elapsed} ms)
              </p>
            ) : null}
          </Panel>
        </div>
      </div>
    </div>
  );
}
