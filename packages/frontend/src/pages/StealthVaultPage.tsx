/**
 * `/stealth-vault` — scan and spend stealth payments.
 *
 * The scanner replays EIP-5564: for every `Announcement` it derives the shared
 * secret with the viewing key, compares the view tag (one byte, so 255/256 of
 * the feed is rejected before any expensive EC math), and only then checks the
 * resulting address. Everything expensive happens in the worker.
 *
 * Withdrawals are signed offline with the recovered stealth key and relayed, so
 * the stealth address never needs ETH — it never even needs to exist as a wallet.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  signStealthWithdrawalEIP712,
  stealthWithdrawalDomain,
  type StealthAnnouncement,
} from '@shadow-bazaar/shared-crypto';
import { isAddress, parseEther } from 'viem';
import { useAccount, useReadContracts } from 'wagmi';

import { publicClient, TARGET_CHAIN_ID } from '@/config/chain';
import { VAULT_ABI, VAULT_ADDRESS } from '@/config/contracts';
import { Button, Copyable, Empty, Field, Note, Panel, Pill, ProgressBar, SectionTitle, Stat } from '@/components/ui';
import { IdentityStatus } from '@/components/IdentityStatus';
import { useIdentityKeys } from '@/hooks/useIdentityKeys';
import { parseViewTag } from '@/lib/announcements';
import { formatEth, shortAddress } from '@/lib/format';
import { RelayError, relayStealthWithdraw } from '@/lib/relayer';
import { pushInspection } from '@/store/inspector';
import { runWorkerJob } from '@/services/workerClient';
import type { WorkerProgress } from '@/workers/protocol';

interface Discovered {
  stealthAddress: `0x${string}`;
  stealthPrivateKey: string;
  viewTag: number;
  balance: bigint;
  nonce: bigint;
}

export function StealthVaultPage() {
  const { isConnected } = useAccount();
  const identity = useIdentityKeys();

  const [progress, setProgress] = useState<WorkerProgress | undefined>();
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState<{ total: number; hits: number; skipped: number } | undefined>();
  const [matches, setMatches] = useState<Array<{ stealthAddress: string; stealthPrivateKey: string; viewTag: number }>>([]);
  const [error, setError] = useState<string | undefined>();

  const [recipient, setRecipient] = useState('');
  const [feeEth, setFeeEth] = useState('0');
  const [busy, setBusy] = useState<string | undefined>();
  const [lastTx, setLastTx] = useState<string | undefined>();

  // Read balances + nonces for every discovered stealth address.
  const { data: balanceData, refetch: refetchBalances } = useReadContracts({
    contracts: matches.flatMap((match) => [
      {
        address: VAULT_ADDRESS,
        abi: VAULT_ABI,
        functionName: 'stealthBalances' as const,
        args: [match.stealthAddress as `0x${string}`] as const,
      },
      {
        address: VAULT_ADDRESS,
        abi: VAULT_ABI,
        functionName: 'withdrawalNonces' as const,
        args: [match.stealthAddress as `0x${string}`] as const,
      },
    ]),
    query: { enabled: matches.length > 0, refetchInterval: 8_000 },
  });

  const discovered: Discovered[] = useMemo(
    () =>
      matches.map((match, index) => ({
        stealthAddress: match.stealthAddress as `0x${string}`,
        stealthPrivateKey: match.stealthPrivateKey,
        viewTag: match.viewTag,
        balance: (balanceData?.[index * 2]?.result as bigint | undefined) ?? 0n,
        nonce: (balanceData?.[index * 2 + 1]?.result as bigint | undefined) ?? 0n,
      })),
    [matches, balanceData],
  );

  const totalBalance = discovered.reduce((sum, item) => sum + item.balance, 0n);

  // Switching wallet (or forgetting the keys) invalidates every match: they were
  // recovered with a different viewing key, so keeping them would show balances
  // the current account cannot spend.
  const identityFingerprint = identity.keys ? `${identity.address}:${identity.keys.pSpend}` : '';
  useEffect(() => {
    setMatches([]);
    setScanned(undefined);
    setLastTx(undefined);
    setError(undefined);
  }, [identityFingerprint]);

  const scan = useCallback(async () => {
    if (!identity.keys) {
      setError('derive your identity keys first');
      return;
    }

    setScanning(true);
    setError(undefined);
    setProgress({ phase: 'Fetching Announcement logs', percent: 8 });

    try {
      const logs = await publicClient.getLogs({
        address: VAULT_ADDRESS,
        event: {
          type: 'event',
          name: 'Announcement',
          inputs: [
            { name: 'schemeId', type: 'uint256', indexed: true },
            { name: 'stealthAddress', type: 'address', indexed: true },
            { name: 'caller', type: 'address', indexed: true },
            { name: 'ephemeralPubKey', type: 'bytes', indexed: false },
            { name: 'metadata', type: 'bytes', indexed: false },
          ],
        },
        fromBlock: 0n,
        toBlock: 'latest',
      });

      const announcements: StealthAnnouncement[] = logs.map((log) => ({
        stealthAddress: (log.args.stealthAddress ?? '0x') as string,
        ephemeralPubKey: (log.args.ephemeralPubKey ?? '0x') as string,
        // `metadata` is attacker-controlled bytes. `BigInt('0x')` throws a
        // SyntaxError, which would escape the per-announcement guard inside the
        // scanner and break the whole scan; `-1` simply never matches.
        viewTag: parseViewTag(log.args.metadata as string | undefined),
      }));

      setProgress({ phase: 'Deriving shared secrets', percent: 35, detail: `${announcements.length} announcements` });

      const result = await runWorkerJob(
        'SCAN_STEALTH_ANNOUNCEMENTS',
        {
          pSpend: identity.keys.pSpend,
          pView: identity.keys.pView,
          announcements,
        },
        setProgress,
      );

      setMatches(result.matches);
      setScanned({
        total: result.stats.scanned,
        hits: result.stats.viewTagHits,
        skipped: result.stats.skippedInvalid,
      });

      pushInspection('stealth', 'Stealth scan complete', {
        scanned: result.stats.scanned,
        viewTagHits: result.stats.viewTagHits,
        skippedInvalid: result.stats.skippedInvalid,
        hitRate:
          result.stats.scanned > 0
            ? `${((result.stats.viewTagHits / result.stats.scanned) * 100).toFixed(1)}%`
            : 'n/a',
        matched: result.matches.map((match) => ({
          stealthAddress: match.stealthAddress,
          viewTag: match.viewTag,
          ephemeralPubKey: match.ephemeralPubKey,
        })),
        scanTimeMs: result.elapsedMs,
        formula: 'h = keccak256(r·P_view) · viewTag = h[0] · P_stealth = P_spend + h·G',
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'scan failed');
    } finally {
      setScanning(false);
      setProgress(undefined);
    }
  }, [identity.keys]);

  const withdraw = useCallback(
    async (item: Discovered) => {
      if (!isAddress(recipient)) {
        setError('enter a valid cold wallet address');
        return;
      }

      // Parse the decimal string exactly — `Number(fee) * 1e18` rounds, and a
      // silent fallback to 0 would quietly under-charge the relayer instead of
      // telling the user their input was wrong.
      let fee: bigint;
      try {
        const raw = (feeEth || '0').trim();
        if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error('digits and at most one decimal point');
        fee = parseEther(raw);
      } catch (cause) {
        setError(`invalid relayer fee: ${cause instanceof Error ? cause.message : 'unparsable'}`);
        return;
      }
      if (fee < 0n) {
        setError('relayer fee cannot be negative');
        return;
      }

      setBusy(item.stealthAddress);
      setError(undefined);
      setLastTx(undefined);

      try {
        const domain = stealthWithdrawalDomain(TARGET_CHAIN_ID, VAULT_ADDRESS);
        const payload = {
          stealthAddress: item.stealthAddress,
          recipient: recipient as `0x${string}`,
          amount: item.balance,
          relayerFee: fee,
          nonce: item.nonce,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600),
        };

        const signature = await signStealthWithdrawalEIP712(item.stealthPrivateKey, domain, payload);

        pushInspection('eip712', 'Withdrawal authorised offline', {
          domain,
          types: {
            StealthWithdrawal: [
              { name: 'stealthAddress', type: 'address' },
              { name: 'recipient', type: 'address' },
              { name: 'amount', type: 'uint256' },
              { name: 'relayerFee', type: 'uint256' },
              { name: 'nonce', type: 'uint256' },
              { name: 'deadline', type: 'uint256' },
            ],
          },
          message: {
            stealthAddress: payload.stealthAddress,
            recipient: payload.recipient,
            amount: payload.amount.toString(),
            relayerFee: payload.relayerFee.toString(),
            nonce: payload.nonce.toString(),
            deadline: payload.deadline.toString(),
          },
          signature,
          note: 'signed with the recovered stealth key — the address holds 0 ETH',
        });

        const relayed = await relayStealthWithdraw({
          stealthAddress: payload.stealthAddress,
          recipient: payload.recipient,
          amount: payload.amount.toString(),
          relayerFee: payload.relayerFee.toString(),
          nonce: payload.nonce.toString(),
          deadline: payload.deadline.toString(),
          signature,
        });

        setLastTx(relayed.txHash);
        pushInspection('relay', 'Stealth withdrawal relayed', {
          ...relayed,
          paidTo: payload.recipient,
          fee: payload.relayerFee.toString(),
        });

        await refetchBalances();
      } catch (cause) {
        const message =
          cause instanceof RelayError
            ? `${cause.code}: ${cause.message}`
            : cause instanceof Error
              ? cause.message
              : 'withdrawal failed';
        setError(message);
      } finally {
        setBusy(undefined);
      }
    },
    [feeEth, recipient, refetchBalances],
  );

  const hitRate = scanned && scanned.total > 0 ? (scanned.hits / scanned.total) * 100 : 0;

  return (
    <div className="space-y-5">
      <Panel className="p-5">
        <SectionTitle
          title="Stealth vault"
          hint="Every sale pays into a fresh address derived from your meta-address. Only you can find them."
          action={
            <Button variant="primary" onClick={() => void scan()} loading={scanning} disabled={!identity.keys}>
              Scan announcements
            </Button>
          }
        />

        {!isConnected ? (
          <Note tone="warn" title="Connect a wallet">
            The scan itself is local, but the vault needs your wallet to derive your viewing key once.
          </Note>
        ) : !identity.keys ? (
          <div className="space-y-2">
            <Note tone="info">
              Derive your identity keys first — one signature, then the scanner can find your payments.
            </Note>
            <IdentityStatus />
          </div>
        ) : (
          <div className="grid gap-2 sm:grid-cols-4">
            <Stat label="announcements" value={scanned?.total ?? '—'} />
            <Stat label="view-tag hits" value={scanned?.hits ?? '—'} hint={`${hitRate.toFixed(1)}% of the feed`} />
            <Stat label="skipped (malformed)" value={scanned?.skipped ?? '—'} hint="junk announcements are ignored" />
            <Stat label="found" value={discovered.length} hint="addresses you control" />
          </div>
        )}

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
        {lastTx ? (
          <div className="mt-3">
            <Note tone="good" title="Withdrawn">
              <span className="font-mono break-all text-[11px]">{lastTx}</span>
            </Note>
          </div>
        ) : null}
      </Panel>

      <div className="grid gap-5 lg:grid-cols-[1.3fr_1fr]">
        <Panel className="p-5">
          <SectionTitle title="Discovered balances" hint={`total ${formatEth(totalBalance)} ETH`} />

          {discovered.length === 0 ? (
            <Empty
              title="Nothing found yet"
              hint="Run a scan. If you have sold something, the payment is waiting at a stealth address."
            />
          ) : (
            <ul className="space-y-2">
              {discovered.map((item) => (
                <li key={item.stealthAddress} className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <Copyable value={item.stealthAddress} />
                      <div className="mt-1 font-mono text-[10px] text-mist-700">
                        viewTag {item.viewTag} · nonce {item.nonce.toString()}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono text-sm text-mist-100">{formatEth(item.balance)} ETH</div>
                      <div className="font-mono text-[10px] text-mist-700">
                        {item.balance === 0n ? 'empty' : 'claimable'}
                      </div>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel className="p-5">
          <SectionTitle title="Gasless withdrawal" hint="Signed offline, relayed by a third party." />

          <div className="space-y-3">
            <Field label="Cold wallet address" hint="Any address. It does not need ETH, ever.">
              <input
                className="input font-mono text-[12px]"
                value={recipient}
                onChange={(event) => setRecipient(event.target.value)}
                placeholder="0x…"
              />
            </Field>

            <Field label="Relayer fee (ETH)" hint="0 keeps the whole balance; a small fee compensates the relayer's gas.">
              <input className="input font-mono" value={feeEth} onChange={(event) => setFeeEth(event.target.value)} inputMode="decimal" />
            </Field>

            <div className="space-y-2">
              {discovered.map((item) => (
                <Button
                  key={item.stealthAddress}
                  variant="primary"
                  className="w-full"
                  disabled={item.balance === 0n || !isAddress(recipient)}
                  loading={busy === item.stealthAddress}
                  onClick={() => void withdraw(item)}
                >
                  Withdraw {formatEth(item.balance)} ETH from {shortAddress(item.stealthAddress)}
                </Button>
              ))}
              {discovered.length === 0 ? (
                <p className="text-center font-mono text-[11px] text-mist-700">scan first</p>
              ) : null}
            </div>
          </div>

          <div className="mt-4 space-y-2">
            <Note tone="neutral" title="What the relayer sees">
              The EIP-712 payload and your signature. It cannot change the recipient or the amount —
              both are inside the signed digest.
            </Note>
            <Pill tone="accent">EIP-5564 · schemeId 1</Pill>
          </div>
        </Panel>
      </div>
    </div>
  );
}
