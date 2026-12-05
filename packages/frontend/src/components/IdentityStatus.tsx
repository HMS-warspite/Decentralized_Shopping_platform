/**
 * Identity status + actions.
 *
 * Without this, the whole privacy flow dead-ends: a seller can never register
 * the public keys a buyer needs to encrypt an address or derive a stealth
 * payout address, and the checkout button stays disabled forever. The component
 * walks the four states a user can be in and offers exactly the one action that
 * moves them forward.
 *
 *   wrong chain -> switch
 *   no keys     -> derive (one signature)
 *   keys only   -> register on-chain (the buyer needs them)
 *   registered  -> done, plus "forget" to wipe the session
 */

import { Pill, Spinner } from '@/components/ui';
import { useIdentityKeys } from '@/hooks/useIdentityKeys';
import { NETWORK_LABEL } from '@/config/chain';
import { shortAddress } from '@/lib/format';

type Variant = 'bar' | 'card';

export function IdentityStatus({ variant = 'card' }: { variant?: Variant }) {
  const identity = useIdentityKeys();

  if (!identity.isConnected) {
    return variant === 'card' ? (
      <div className="rounded-lg border border-ink-700 bg-ink-900/60 px-3 py-2.5 text-[12px] text-mist-500">
        Connect a wallet to derive your identity keys.
      </div>
    ) : null;
  }

  const buttonClass =
    variant === 'bar'
      ? 'rounded px-2 py-1 text-[11px] font-medium'
      : 'btn px-3 py-1.5 text-[12px]';

  const primary =
    variant === 'bar'
      ? `${buttonClass} bg-cyan-400/15 text-cyan-200 ring-1 ring-inset ring-cyan-400/40 hover:bg-cyan-400/25`
      : `${buttonClass} bg-cyan-400/15 text-cyan-200 ring-1 ring-inset ring-cyan-400/40 hover:bg-cyan-400/25`;
  const ghost =
    variant === 'bar'
      ? `${buttonClass} text-mist-400 hover:bg-ink-800 hover:text-mist-100`
      : `${buttonClass} text-mist-300 ring-1 ring-inset ring-ink-600 hover:bg-ink-800`;

  const shell =
    variant === 'bar'
      ? 'flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-ink-800 bg-ink-900/50 px-5 py-1.5'
      : 'flex flex-wrap items-center gap-3 rounded-lg border border-ink-700 bg-ink-900/60 px-3 py-2.5';

  return (
    <div className={shell}>
      <span className="label">identity</span>

      {identity.isWrongNetwork ? (
        <>
          <Pill tone="bad">wrong network</Pill>
          <span className="text-[12px] text-mist-400">
            expected {NETWORK_LABEL} — your keys are bound to a chain id.
          </span>
          <button type="button" className={primary} onClick={() => identity.switchNetwork()}>
            Switch network
          </button>
        </>
      ) : !identity.keys ? (
        <>
          <Pill tone="warn">not derived</Pill>
          <span className="text-[12px] text-mist-400">
            One signature derives your X25519 + EIP-5564 keys (deterministic, never leaves this tab).
          </span>
          <button
            type="button"
            className={primary}
            disabled={identity.isDeriving}
            onClick={() => void identity.derive()}
          >
            {identity.isDeriving ? <Spinner size={11} /> : null}
            Derive keys
          </button>
        </>
      ) : identity.registered ? (
        <>
          <Pill tone="good">registered on-chain</Pill>
          <span className="font-mono text-[10px] text-mist-700">
            {shortAddress(identity.keys.encryptionPubKey, 8, 6)}
          </span>
          <button type="button" className={ghost} onClick={() => identity.forget()}>
            Forget keys
          </button>
        </>
      ) : (
        <>
          <Pill tone="warn">keys derived · not registered</Pill>
          <span className="text-[12px] text-mist-400">
            Buyers need your public keys on-chain to encrypt an address and derive a stealth payout.
          </span>
          <button
            type="button"
            className={primary}
            disabled={identity.isRegistering}
            onClick={() => void identity.register()}
          >
            {identity.isRegistering ? <Spinner size={11} /> : null}
            Register identity on-chain
          </button>
          <button type="button" className={ghost} onClick={() => identity.forget()}>
            Forget
          </button>
        </>
      )}

      {identity.error ? (
        <span className="font-mono text-[10px] text-rose-300">{identity.error}</span>
      ) : null}
    </div>
  );
}
