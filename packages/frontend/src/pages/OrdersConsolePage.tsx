/**
 * `/orders` — the dual-track order console.
 *
 * This page is where the two settlement mechanisms become visible:
 *
 *  - physical: accept (lock collateral) -> ship -> confirm, with three timeout
 *    escape hatches and the mutual-assured-destruction button;
 *  - digital: reveal key -> challenge window -> the buyer decrypts the bundle in
 *    the worker, verifies every node, and either saves the file or submits a
 *    fraud proof that burns the seller's collateral and wipes their reputation.
 */

import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  useAccount,
  useBlock,
  useReadContract,
  useReadContracts,
  useWatchContractEvent,
  useWriteContract,
} from 'wagmi';

import { publicClient } from '@/config/chain';
import { CORE_ABI, CORE_ADDRESS, VAULT_ABI, VAULT_ADDRESS } from '@/config/contracts';
import { Button, Copyable, Empty, Modal, Note, Panel, Pill, ProgressBar, SectionTitle, Stat, Tabs } from '@/components/ui';
import { useOrders, useProduct } from '@/hooks/useProtocolData';
import { formatDuration, formatEth, shortAddress, timeAgo } from '@/lib/format';
import { downloadBlob, downloadJson } from '@/lib/bmt';
import { ORDER_STATUS_META, type OrderView } from '@/lib/protocol';
import { fetchBytes } from '@/services/ipfsService';
import { runWorkerJob } from '@/services/workerClient';
import { pushInspection } from '@/store/inspector';
import { useListingKeys } from '@/store/listingKeys';
import type { VerifyBundleResult, WorkerProgress } from '@/workers/protocol';

/** The five on-chain timeout constants, read once. */
function useTimeouts() {
  const { data } = useReadContracts({
    contracts: [
      { address: CORE_ADDRESS, abi: CORE_ABI, functionName: 'ACCEPT_TIMEOUT' },
      { address: CORE_ADDRESS, abi: CORE_ABI, functionName: 'SHIP_TIMEOUT' },
      { address: CORE_ADDRESS, abi: CORE_ABI, functionName: 'DELIVERY_TIMEOUT' },
      { address: CORE_ADDRESS, abi: CORE_ABI, functionName: 'REVEAL_TIMEOUT' },
      { address: CORE_ADDRESS, abi: CORE_ABI, functionName: 'CHALLENGE_WINDOW' },
    ],
    query: { staleTime: Infinity },
  });

  const at = (index: number) => Number((data?.[index]?.result as bigint | undefined) ?? 0n);

  return {
    accept: at(0),
    ship: at(1),
    delivery: at(2),
    reveal: at(3),
    challenge: at(4),
  };
}

export function OrdersConsolePage() {
  const { address, isConnected } = useAccount();
  const { mine, refetch, isLoading } = useOrders(address);
  const [tab, setTab] = useState<'buying' | 'selling'>('buying');

  const buying = useMemo(
    () => mine.filter((order) => order.buyer.toLowerCase() === address?.toLowerCase()),
    [mine, address],
  );
  const selling = useMemo(
    () => mine.filter((order) => order.seller.toLowerCase() === address?.toLowerCase()),
    [mine, address],
  );

  const visible = tab === 'buying' ? buying : selling;

  return (
    <div className="space-y-5">
      <EscrowHeader />

      <SectionTitle
        title="Orders"
        hint="Every state transition is on-chain; the UI only offers the ones the contract will accept."
        action={
          <Tabs
            value={tab}
            onChange={setTab}
            options={[
              { value: 'buying', label: 'Buying', count: buying.length },
              { value: 'selling', label: 'Selling', count: selling.length },
            ]}
          />
        }
      />

      {!isConnected ? (
        <Empty title="Connect a wallet" hint="Orders are indexed by the connected account." />
      ) : isLoading ? (
        <Panel className="h-40 animate-pulse" />
      ) : visible.length === 0 ? (
        <Empty
          title={tab === 'buying' ? 'No purchases yet' : 'No sales yet'}
          hint={tab === 'buying' ? 'Buy something from the marketplace to see the flow.' : 'List a product, then accept an order here.'}
        />
      ) : (
        <div className="space-y-3">
          {visible.map((order) => (
            <OrderCard
              key={order.id.toString()}
              order={order}
              role={tab === 'buying' ? 'buyer' : 'seller'}
              onChanged={() => void refetch()}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Pull-over-push balance + one-click withdrawal. */
function EscrowHeader() {
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();

  const { data, refetch } = useReadContract({
    address: VAULT_ADDRESS,
    abi: VAULT_ABI,
    functionName: 'pendingWithdrawals',
    args: address ? [address] : undefined,
    query: { enabled: Boolean(address), refetchInterval: 6_000 },
  });

  const pending = (data as bigint | undefined) ?? 0n;

  const withdraw = useCallback(async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      const hash = await writeContractAsync({
        address: VAULT_ADDRESS,
        abi: VAULT_ABI,
        functionName: 'withdrawPending',
      });
      await publicClient.waitForTransactionReceipt({ hash });
      pushInspection('relay', 'Pending balance withdrawn', { txHash: hash, amount: pending.toString() });
      setMessage(`withdrawn ${formatEth(pending)} ETH`);
      await refetch();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : 'withdrawal failed');
    } finally {
      setBusy(false);
    }
  }, [pending, refetch, writeContractAsync]);

  return (
    <Panel className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="flex items-center gap-4">
        <div>
          <div className="label">pending balance</div>
          <div className="mt-0.5 font-mono text-lg text-mist-100">{formatEth(pending)} ETH</div>
        </div>
        <div className="hidden max-w-sm text-[11px] leading-relaxed text-mist-500 sm:block">
          Refunds and bounties are credited here instead of being pushed, so a contract that rejects
          ETH can never brick a settlement.
        </div>
      </div>
      <div className="flex items-center gap-2">
        {message ? <span className="font-mono text-[11px] text-mist-500">{message}</span> : null}
        <Button variant="primary" onClick={() => void withdraw()} loading={busy} disabled={pending === 0n}>
          Withdraw {formatEth(pending)} ETH
        </Button>
      </div>
    </Panel>
  );
}

type Role = 'buyer' | 'seller';

function OrderCard({ order, role, onChanged }: { order: OrderView; role: Role; onChanged: () => void }) {
  const { writeContractAsync } = useWriteContract();
  const { data: block } = useBlock({ watch: true });
  const timeouts = useTimeouts();

  const { product, metadata } = useProduct(order.productId);
  const listingKey = useListingKeys((state) => state.byProduct[order.productId.toString()]);

  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [showSlash, setShowSlash] = useState(false);
  const [slashAck, setSlashAck] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [proofText, setProofText] = useState('');
  const [progress, setProgress] = useState<WorkerProgress | undefined>();
  const [verification, setVerification] = useState<VerifyBundleResult | undefined>();

  // Live key announcements: the seller reveals, the buyer's tab reacts without a
  // refresh. `order.revealedKey` is the fallback for a page loaded after the fact.
  const [announcedKey, setAnnouncedKey] = useState<string | undefined>();
  useWatchContractEvent({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    eventName: 'DigitalKeyRevealed',
    args: { orderId: order.id },
    onLogs: (logs) => {
      const first = logs[0] as unknown as { args?: { key?: string } } | undefined;
      if (first?.args?.key) setAnnouncedKey(first.args.key);
    },
  });

  const now = Number(block?.timestamp ?? BigInt(Math.floor(Date.now() / 1000)));
  const meta = ORDER_STATUS_META[order.status];

  const canCancelUnaccepted = order.status === 'Paid' && now >= order.createdAt + timeouts.accept;
  const canCancelUnshipped = order.status === 'Accepted' && now >= order.stateUpdatedAt + timeouts.ship;
  const canCancelUnrevealed = order.status === 'Accepted' && now >= order.stateUpdatedAt + timeouts.reveal;
  const canClaimDelivery = order.status === 'Shipped' && now >= order.stateUpdatedAt + timeouts.delivery;
  const canAccuse = order.status === 'Shipped';
  const challengeOpen = order.status === 'KeyRevealed' && now < order.stateUpdatedAt + timeouts.challenge;

  const revealedKey = announcedKey ?? order.revealedKey;

  const run = useCallback(
    async (label: string, action: () => Promise<`0x${string}`>) => {
      setBusy(label);
      setError(undefined);
      setNotice(undefined);
      try {
        const hash = await action();
        await publicClient.waitForTransactionReceipt({ hash });
        setNotice(`${label} confirmed`);
        pushInspection('note', label, { txHash: hash, orderId: order.id.toString() });
        onChanged();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : `${label} failed`);
      } finally {
        setBusy(undefined);
      }
    },
    [onChanged, order.id],
  );

  const accept = () =>
    run('Accept order', async () => {
      const collateral = (await publicClient.readContract({
        address: CORE_ADDRESS,
        abi: CORE_ABI,
        functionName: 'previewCollateral',
        args: [order.seller, order.price],
      })) as bigint;

      pushInspection('collateral', 'Collateral locked', {
        rate: 'rate(R) = max(2000, 10000·(1 − 0.15·ln(1+R)))',
        price: order.price.toString(),
        collateral: collateral.toString(),
        snapshot: 'computed at order creation, not now',
      });

      return order.type === 'physical'
        ? writeContractAsync({
            address: CORE_ADDRESS,
            abi: CORE_ABI,
            functionName: 'acceptPhysicalOrder',
            args: [order.id],
            value: order.sellerCollateral,
          })
        : writeContractAsync({
            address: CORE_ADDRESS,
            abi: CORE_ABI,
            functionName: 'acceptDigitalOrder',
            args: [order.id],
            value: order.sellerCollateral,
          });
    });

  const ship = () =>
    run('Mark shipped', async () => {
      const proof = { note: proofText || 'dispatched', at: Date.now() };
      // The proof blob is uploaded, only its CID goes on-chain.
      const { uploadJson } = await import('@/services/ipfsService');
      const ref = await uploadJson(proof);
      return writeContractAsync({
        address: CORE_ADDRESS,
        abi: CORE_ABI,
        functionName: 'markShipped',
        args: [order.id, ref.uri],
      });
    });

  const reveal = () =>
    run('Reveal key', async () => {
      const key = (listingKey?.key ?? keyInput).trim();
      if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('a 32-byte hex key is required');

      pushInspection('fairswap', 'Key revealed', {
        orderId: order.id.toString(),
        key,
        keyHash: product?.digital.keyHash,
        note: 'keccak256(key) must equal the committed keyHash — the contract enforces it',
      });

      return writeContractAsync({
        address: CORE_ADDRESS,
        abi: CORE_ABI,
        functionName: 'revealDigitalKey',
        args: [order.id, key as `0x${string}`],
      });
    });

  const decrypt = useCallback(async () => {
    if (!product || !metadata) {
      setError('product metadata is unavailable');
      return;
    }
    if (!revealedKey || !/^0x[0-9a-fA-F]{64}$/.test(revealedKey)) {
      setError('the seller has not revealed a valid key yet');
      return;
    }

    setBusy('Decrypt');
    setError(undefined);
    setVerification(undefined);
    setProgress(undefined);

    try {
      const ciphertext = await fetchBytes(product.digital.encryptedFileCID);
      // 2N nodes, N = 2^depth (the tree pads to a power of two).
      const nodeCount = 2 ** (product.digital.bmtDepth + 1);

      const result = await runWorkerJob(
        'VERIFY_FAIRSWAP_BUNDLE',
        {
          ciphertext,
          key: revealedKey,
          plainRoot: product.digital.plainRoot,
          nodeCount,
          expectedFileLength: metadata.fileLength,
          expectedEncRoot: product.digital.encRoot,
        },
        setProgress,
      );

      setVerification(result);

      pushInspection('fairswap', result.valid ? 'Bundle verified' : `Fraud detected (${result.fraudType})`, {
        orderId: order.id.toString(),
        encRoot: product.digital.encRoot,
        plainRoot: product.digital.plainRoot,
        key: revealedKey,
        nodeCount,
        expectedFileLength: metadata.fileLength,
        valid: result.valid,
        ...(result.valid
          ? { recoveredBytes: result.fileBytes.byteLength }
          : { fraudType: result.fraudType, reason: result.reason, proof: result.proof }),
      });

      if (result.valid) {
        downloadBlob(result.fileBytes, metadata.fileName ?? `order-${order.id}.bin`, metadata.mimeType);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'verification failed');
    } finally {
      setBusy(undefined);
      setProgress(undefined);
    }
  }, [metadata, order.id, product, revealedKey]);

  const submitFraudProof = () =>
    run('Submit fraud proof', async () => {
      if (!verification || verification.valid) throw new Error('nothing to prove');

      if (verification.fraudType === 'ROOT') {
        const proof = verification.proof as Extract<typeof verification.proof, { index: number }>;
        return writeContractAsync({
          address: CORE_ADDRESS,
          abi: CORE_ABI,
          functionName: 'submitRootFraudProof',
          args: [order.id, proof.encNode as `0x${string}`, proof.siblings as `0x${string}`[]],
        });
      }

      const proof = verification.proof as Extract<typeof verification.proof, { parentIndex: number }>;
      return writeContractAsync({
        address: CORE_ADDRESS,
        abi: CORE_ABI,
        functionName: 'submitNodeFraudProof',
        args: [
          order.id,
          proof.parentIndex,
          proof.parentNode as `0x${string}`,
          proof.leftNode as `0x${string}`,
          proof.rightNode as `0x${string}`,
          proof.parentSiblings as `0x${string}`[],
          proof.leftSiblings as `0x${string}`[],
          proof.rightSiblings as `0x${string}`[],
        ],
      });
    });

  return (
    <Panel className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Link to={`/product/${order.productId}`} className="text-sm font-medium text-mist-100 hover:underline">
              Order #{order.id.toString()}
            </Link>
            <Pill tone={meta.tone === 'neutral' ? 'neutral' : meta.tone}>{meta.label}</Pill>
            <Pill tone={order.type === 'digital' ? 'accent' : 'neutral'}>{order.type}</Pill>
          </div>
          <div className="mt-1 font-mono text-[11px] text-mist-700">
            {role === 'buyer' ? `seller ${shortAddress(order.seller)}` : `buyer ${shortAddress(order.buyer)}`}
            {' · '}
            {formatEth(order.price)} ETH · deposit {formatEth(order.buyerDeposit)} · collateral{' '}
            {formatEth(order.sellerCollateral)}
            {' · '}
            {timeAgo(order.createdAt)}
          </div>
        </div>
        <div className="text-right">
          <div className="label">stealth payout</div>
          <Copyable value={order.stealthAddress} />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {/* seller actions */}
        {role === 'seller' && order.status === 'Paid' ? (
          <Button variant="primary" onClick={() => void accept()} loading={busy === 'Accept order'}>
            Accept · lock {formatEth(order.sellerCollateral)} ETH
          </Button>
        ) : null}

        {role === 'seller' && order.status === 'Accepted' && order.type === 'physical' ? (
          <>
            <input
              className="input max-w-[240px]"
              placeholder="carrier / tracking note"
              value={proofText}
              onChange={(event) => setProofText(event.target.value)}
            />
            <Button variant="primary" onClick={() => void ship()} loading={busy === 'Mark shipped'}>
              Mark shipped
            </Button>
          </>
        ) : null}

        {role === 'seller' && order.status === 'Accepted' && order.type === 'digital' ? (
          <>
            {listingKey ? (
              <Pill tone="good">key in this tab · {listingKey.fileName}</Pill>
            ) : (
              <input
                className="input max-w-[340px] font-mono"
                placeholder="paste the 32-byte key (0x…)"
                value={keyInput}
                onChange={(event) => setKeyInput(event.target.value)}
              />
            )}
            <Button variant="primary" onClick={() => void reveal()} loading={busy === 'Reveal key'}>
              Reveal key
            </Button>
          </>
        ) : null}

        {/* buyer actions */}
        {role === 'buyer' && order.status === 'Shipped' ? (
          <Button
            variant="primary"
            onClick={() =>
              void run('Confirm delivery', () =>
                writeContractAsync({
                  address: CORE_ADDRESS,
                  abi: CORE_ABI,
                  functionName: 'confirmDelivery',
                  args: [order.id],
                }),
              )
            }
            loading={busy === 'Confirm delivery'}
          >
            Confirm delivery
          </Button>
        ) : null}

        {role === 'buyer' && order.type === 'digital' && order.status === 'KeyRevealed' ? (
          <>
            <Button variant="primary" onClick={() => void decrypt()} loading={busy === 'Decrypt'}>
              Decrypt & verify bundle
            </Button>
            {challengeOpen ? (
              <span className="font-mono text-[11px] text-amber-300/80">
                challenge window open · {formatDuration(order.stateUpdatedAt + timeouts.challenge - now)}
              </span>
            ) : null}
          </>
        ) : null}

        {role === 'buyer' && canCancelUnaccepted ? (
          <Button
            variant="ghost"
            onClick={() =>
              void run('Cancel unaccepted', () =>
                writeContractAsync({
                  address: CORE_ADDRESS,
                  abi: CORE_ABI,
                  functionName: 'cancelUnaccepted',
                  args: [order.id],
                }),
              )
            }
            loading={busy === 'Cancel unaccepted'}
          >
            Cancel (seller never accepted)
          </Button>
        ) : null}

        {role === 'buyer' && canCancelUnshipped ? (
          <Button
            variant="ghost"
            onClick={() =>
              void run('Cancel unshipped', () =>
                writeContractAsync({
                  address: CORE_ADDRESS,
                  abi: CORE_ABI,
                  functionName: 'cancelUnshipped',
                  args: [order.id],
                }),
              )
            }
            loading={busy === 'Cancel unshipped'}
          >
            Cancel + claim collateral
          </Button>
        ) : null}

        {role === 'buyer' && order.type === 'digital' && canCancelUnrevealed ? (
          <Button
            variant="ghost"
            onClick={() =>
              void run('Cancel unrevealed', () =>
                writeContractAsync({
                  address: CORE_ADDRESS,
                  abi: CORE_ABI,
                  functionName: 'cancelUnrevealed',
                  args: [order.id],
                }),
              )
            }
            loading={busy === 'Cancel unrevealed'}
          >
            Cancel (key never revealed)
          </Button>
        ) : null}

        {canClaimDelivery ? (
          <Button
            variant="ghost"
            onClick={() =>
              void run('Claim delivery timeout', () =>
                writeContractAsync({
                  address: CORE_ADDRESS,
                  abi: CORE_ABI,
                  functionName: 'claimDeliveryTimeout',
                  args: [order.id],
                }),
              )
            }
            loading={busy === 'Claim delivery timeout'}
          >
            Auto-settle (delivery window elapsed)
          </Button>
        ) : null}

        {role === 'buyer' && canAccuse ? (
          <Button variant="danger" onClick={() => setShowSlash(true)}>
            Claim counterfeit (mutual burn)
          </Button>
        ) : null}
      </div>

      {progress ? (
        <div className="mt-3">
          <ProgressBar percent={progress.percent} phase={progress.phase} detail={progress.detail} />
        </div>
      ) : null}

      {error ? (
        <div className="mt-3">
          <Note tone="bad">{error}</Note>
        </div>
      ) : null}
      {notice ? (
        <div className="mt-3">
          <Note tone="good">{notice}</Note>
        </div>
      ) : null}

      {verification && !verification.valid ? (
        <div className="mt-3 space-y-2">
          <Note tone="bad" title={`FairSwap fraud detected — ${verification.fraudType}`}>
            {verification.reason}
          </Note>
          <div className="grid gap-2 sm:grid-cols-2">
            <Stat
              label="broken node"
              value={
                verification.fraudType === 'ROOT'
                  ? `root (index 1)`
                  : `#${(verification.proof as { parentIndex: number }).parentIndex}`
              }
              hint={verification.fraudType === 'ROOT' ? 'plainRoot mismatch' : 'decrypted parent ≠ H(left‖right)'}
            />
            <Stat label="proof size" value={`${verification.elapsedMs} ms`} hint="localised without rehashing the tree" />
          </div>
          <Button variant="danger" onClick={() => void submitFraudProof()} loading={busy === 'Submit fraud proof'}>
            Submit fraud proof · claim the bounty
          </Button>
        </div>
      ) : null}

      {verification?.valid ? (
        <div className="mt-3">
          <Note tone="good" title="Bundle verified — file saved">
            {verification.fileBytes.byteLength} bytes recovered, every node matched its parent and the
            plaintext root matched the on-chain commitment.
          </Note>
        </div>
      ) : null}

      {order.type === 'digital' && order.status === 'Completed' ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="ghost" onClick={() => void decrypt()} loading={busy === 'Decrypt'}>
            Re-verify & download again
          </Button>
          <Button
            variant="ghost"
            onClick={() =>
              downloadJson(
                {
                  orderId: order.id.toString(),
                  productId: order.productId.toString(),
                  revealedKey,
                  encRoot: product?.digital.encRoot,
                  plainRoot: product?.digital.plainRoot,
                  fileLength: metadata?.fileLength,
                },
                `fairswap-${order.id}.json`,
              )
            }
          >
            Export verification bundle
          </Button>
        </div>
      ) : null}

      <Modal open={showSlash} onClose={() => setShowSlash(false)} title="Mutual assured destruction" width="max-w-lg">
        <div className="space-y-3">
          <Note tone="bad" title="You are about to burn the full price">
            This is only rational if the item really is counterfeit. Both sides lose:
          </Note>
          <div className="space-y-1.5 rounded-lg border border-ink-700 bg-ink-950/60 p-3 font-mono text-[11px] text-mist-300">
            <div>burned = price + d_B + d_S = {(formatEth(order.price + order.buyerDeposit + order.sellerCollateral))} ETH</div>
            <div>refunded to you = 0</div>
            <div>seller reputation → 0, slashedCount +1</div>
          </div>
          <p className="text-[12px] leading-relaxed text-mist-500">
            If you received genuine goods, confirming delivery returns your deposit and costs nothing.
            Burning the price makes a false accusation strictly worse than honesty — that is the
            incentive this mechanism is built on.
          </p>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={slashAck} onChange={(event) => setSlashAck(event.target.checked)} className="mt-0.5" />
            <span className="text-[12px] text-mist-300">
              I understand I forfeit the full price and the seller forfeits their collateral.
            </span>
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setShowSlash(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={!slashAck}
              loading={busy === 'Mutual burn'}
              onClick={() => {
                setShowSlash(false);
                void run('Mutual burn', () =>
                  writeContractAsync({
                    address: CORE_ADDRESS,
                    abi: CORE_ABI,
                    functionName: 'triggerMutuallyAssuredSlash',
                    args: [order.id],
                  }),
                );
              }}
            >
              Burn {(formatEth(order.price + order.buyerDeposit + order.sellerCollateral))} ETH
            </Button>
          </div>
        </div>
      </Modal>
    </Panel>
  );
}
