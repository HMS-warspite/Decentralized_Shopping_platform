/**
 * App shell: top navigation, wallet button, live relayer badge.
 */

import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { NavLink, Outlet } from 'react-router-dom';

import { NETWORK_LABEL, RELAYER_URL } from '@/config/chain';
import { IdentityStatus } from '@/components/IdentityStatus';
import { isLiveConnector, clearSnapshot } from '@/lib/wagmiStorage';
import { useNotice } from '@/store/notice';
import { useAccount, useDisconnect } from 'wagmi';
import { fetchRelayerHealth } from '@/lib/relayer';
import { cx } from '@/components/ui';

const NAV = [
  { to: '/', label: 'Marketplace', end: true },
  { to: '/sell', label: 'Sell' },
  { to: '/orders', label: 'Orders' },
  { to: '/zk-review', label: 'ZK Review' },
  { to: '/stealth-vault', label: 'Stealth Vault' },
];

/** Live relayer probe — the UI must tell you when the relayer is down. */
function RelayerBadge() {
  const { data, isError } = useQuery({
    queryKey: ['relayer-health'],
    queryFn: fetchRelayerHealth,
    refetchInterval: 15_000,
    retry: false,
    staleTime: 5_000,
  });

  const ok = Boolean(data) && !isError;

  return (
    <div
      className="hidden items-center gap-1.5 rounded-full border border-ink-700 bg-ink-900/70 px-2.5 py-1 md:flex"
      title={ok ? `relayer ${data?.relayerAddress} · ${data?.relayerBalanceEth} ETH` : `cannot reach ${RELAYER_URL}`}
    >
      <span className={cx('h-1.5 w-1.5 rounded-full', ok ? 'bg-emerald-400' : 'bg-rose-500')} />
      <span className="font-mono text-[10px] text-mist-500">
        relayer {ok ? 'online' : 'offline'}
      </span>
    </div>
  );
}

/**
 * Wallet/relay notices. Auto-dismisses so it cannot pile up, and restarts its
 * timer whenever a new notice arrives (`seq` changes).
 */
function NoticeBanner() {
  const { message, tone, seq, clear } = useNotice();

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(clear, 8_000);
    return () => clearTimeout(timer);
  }, [message, seq, clear]);

  if (!message) return null;

  const palette =
    tone === 'bad'
      ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
      : tone === 'warn'
        ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
        : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200';

  return (
    <div className="fixed left-1/2 top-3 z-50 w-[min(92vw,720px)] -translate-x-1/2 animate-fade-up">
      <div className={`flex items-start gap-3 rounded-lg border px-3 py-2 text-[12px] shadow-panel ${palette}`}>
        <span className="flex-1 leading-relaxed">{message}</span>
        <button type="button" onClick={clear} className="rounded px-1 opacity-70 hover:opacity-100">
          ✕
        </button>
      </div>
    </div>
  );
}

/**
 * Boot-time repair.
 *
 * If the persisted session hydrates into a connection whose connector is plain
 * data (stale store, HMR rebuild, wallet extension swap), the header would show a
 * connected account that can never sign. Drop it immediately so the user sees
 * "Connect Wallet" instead of an error on the first click.
 */
function WalletSessionGuard() {
  const { status, connector, isConnected } = useAccount();
  const { disconnectAsync } = useDisconnect();

  useEffect(() => {
    if (!isConnected) return;
    if (status === 'connected' && isLiveConnector(connector)) return;

    void disconnectAsync().catch(() => {});
    clearSnapshot(typeof window === 'undefined' ? undefined : window.localStorage);
    useNotice
      .getState()
      .push('检测到失效的钱包连接，已自动清理，请重新点击右上角 Connect Wallet', 'warn');
  }, [isConnected, status, connector, disconnectAsync]);

  return null;
}

export function Layout() {
  const { isConnected } = useAccount();

  return (
    <div className="flex min-h-full flex-col">
      <NoticeBanner />
      <WalletSessionGuard />

      <header className="sticky top-0 z-30 border-b border-ink-700/80 bg-ink-950/85 backdrop-blur">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-6 gap-y-3 px-5 py-3">
          <NavLink to="/" className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-br from-cyan-400/30 to-violet-500/30 ring-1 ring-inset ring-cyan-400/40">
              <span className="font-mono text-[13px] font-bold text-cyan-300">S</span>
            </span>
            <span className="text-sm font-semibold tracking-tight text-mist-100">
              ShadowBazaar
            </span>
            <span className="hidden rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] text-mist-500 sm:inline">
              {NETWORK_LABEL}
            </span>
          </NavLink>

          <nav className="order-3 flex w-full items-center gap-1 overflow-x-auto md:order-none md:w-auto">
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cx(
                    'whitespace-nowrap rounded-md px-2.5 py-1.5 text-[13px] transition-colors',
                    isActive
                      ? 'bg-ink-800 text-mist-100'
                      : 'text-mist-500 hover:bg-ink-900 hover:text-mist-200',
                  )
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-2">
            <RelayerBadge />
            <ConnectButton
              showBalance={false}
              chainStatus="icon"
              accountStatus={{ smallScreen: 'avatar', largeScreen: 'address' }}
            />
          </div>
        </div>
      </header>

      {/* Identity state strip: every privacy action depends on these keys, so the
          four states are always visible instead of hiding inside a menu. */}
      {isConnected ? <IdentityStatus variant="bar" /> : null}

      <main className="mx-auto w-full max-w-[1400px] flex-1 px-5 py-6">
        <Outlet />
      </main>

      <footer className="border-t border-ink-800 px-5 py-4">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-mist-700">
          <span>0% platform commission · pull-over-push settlement · every payment to a one-time stealth address</span>
          <span>shadowbazaar · zk + fairswap + eip-5564</span>
        </div>
      </footer>
    </div>
  );
}
