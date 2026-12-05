/**
 * Wallet readiness guard.
 *
 * wagmi can end up in a state where `useAccount()` reports `connected` while the
 * connector is a deserialised plain object (stale `wagmi.store`, HMR rebuild, or
 * a wallet extension that changed its provider after a reload). Every write or
 * signature then throws the opaque
 *
 *     connection.connector.getChainId is not a function
 *
 * `ensure()` turns that into something actionable: it clears the broken session,
 * tells the user to reconnect, and returns the live connector so the caller can
 * pass it explicitly to `signMessage` / `writeContract`.
 */

import type { Connector } from 'wagmi';
import { useAccount, useDisconnect } from 'wagmi';
import { useCallback } from 'react';

import { clearSnapshot, isLiveConnector } from '@/lib/wagmiStorage';
import { pushNotice } from '@/store/notice';

export interface WalletReady {
  /** True when a wallet is connected AND the connector is a live instance. */
  ready: boolean;
  /** The live connector, or undefined. */
  connector?: Connector;
  /**
   * Resolve the connector to use. On failure it disconnects, wipes the persisted
   * snapshot, shows a notice and returns `undefined`.
   */
  ensure: () => Promise<Connector | undefined>;
}

export function useWalletReady(): WalletReady {
  const { status, connector, isConnected } = useAccount();
  const { disconnectAsync } = useDisconnect();

  const ready = isConnected && status === 'connected' && isLiveConnector(connector);

  const ensure = useCallback(async (): Promise<Connector | undefined> => {
    if (ready && isLiveConnector(connector)) return connector as Connector;

    // A broken link cannot be repaired in place: drop it and start over.
    try {
      await disconnectAsync();
    } catch {
      // The connector is already unusable; nothing to await.
    }
    clearSnapshot(typeof window === 'undefined' ? undefined : window.localStorage);
    pushNotice('钱包连接状态已失效，请重新点击右上角 Connect Wallet', 'warn');
    return undefined;
  }, [ready, connector, disconnectAsync]);

  return { ready, connector: ready ? (connector as Connector) : undefined, ensure };
}
