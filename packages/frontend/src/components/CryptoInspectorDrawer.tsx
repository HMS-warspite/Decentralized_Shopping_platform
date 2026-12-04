/**
 * Floating Crypto Inspector.
 *
 * A bottom-right drawer that shows the *actual* payload of the last operations:
 * the ECIES envelope, the BMT report, the Groth16 proof, the ECDH parameters,
 * the EIP-712 digest. Every entry is pushed by the page that produced it, so
 * this panel can never drift from what really happened.
 */

import { useMemo, useState } from 'react';

import { useInspector, type InspectorKind } from '@/store/inspector';
import { cx } from '@/components/ui';

const KIND_LABEL: Record<InspectorKind, string> = {
  collateral: 'Collateral',
  ecies: 'ECIES',
  fairswap: 'FairSwap',
  groth16: 'Groth16',
  stealth: 'EIP-5564',
  eip712: 'EIP-712',
  relay: 'Relay',
  note: 'Note',
};

const KIND_TONE: Record<InspectorKind, string> = {
  collateral: 'text-amber-300',
  ecies: 'text-emerald-300',
  fairswap: 'text-violet-300',
  groth16: 'text-cyan-300',
  stealth: 'text-sky-300',
  eip712: 'text-fuchsia-300',
  relay: 'text-lime-300',
  note: 'text-mist-300',
};

/** Pretty-print with bigints rendered as decimal strings. */
function stringify(value: unknown): string {
  try {
    return JSON.stringify(
      value,
      (_key, item) => (typeof item === 'bigint' ? item.toString() : item),
      2,
    );
  } catch {
    return String(value);
  }
}

export function CryptoInspectorDrawer() {
  const { entries, open, unseen, setOpen, clear } = useInspector();
  const [expanded, setExpanded] = useState<string | undefined>(entries[0]?.id);

  const latest = entries[0];
  const label = useMemo(
    () => (latest ? `${KIND_LABEL[latest.kind]} · ${latest.title}` : 'no activity yet'),
    [latest],
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={cx(
          'fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full border border-ink-600',
          'bg-ink-850/95 px-4 py-2.5 text-xs font-medium text-mist-200 shadow-panel backdrop-blur',
          'transition-colors hover:border-neon-cyan/50 hover:text-mist-100',
        )}
      >
        <span className="relative flex h-2 w-2">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-60" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-cyan-400" />
        </span>
        Crypto Inspector
        {unseen > 0 && !open ? (
          <span className="rounded-full bg-cyan-400/20 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
            {unseen}
          </span>
        ) : null}
      </button>

      {open ? (
        <aside className="fixed bottom-0 right-0 z-40 flex h-[78vh] w-full max-w-[560px] animate-fade-up flex-col border-l border-t border-ink-700 bg-ink-900/97 backdrop-blur-md">
          <header className="flex items-start justify-between gap-3 border-b border-ink-700 px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Crypto Inspector</h2>
              <p className="mt-0.5 font-mono text-[11px] text-mist-500">{label}</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={clear}
                className="rounded px-2 py-1 text-[11px] text-mist-500 hover:bg-ink-800 hover:text-mist-200"
              >
                clear
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded px-2 py-1 text-mist-500 hover:bg-ink-800 hover:text-mist-100"
                aria-label="close inspector"
              >
                ✕
              </button>
            </div>
          </header>

          <div className="flex-1 overflow-y-auto px-3 py-3">
            {entries.length === 0 ? (
              <p className="px-1 py-8 text-center text-xs leading-relaxed text-mist-700">
                Nothing captured yet.
                <br />
                Derive your identity keys, list a digital item, or open a product to see the
                underlying cryptography here.
              </p>
            ) : (
              <ul className="space-y-2">
                {entries.map((entry) => {
                  const isOpen = expanded === entry.id;
                  return (
                    <li key={entry.id} className="rounded-lg border border-ink-700 bg-ink-850/70">
                      <button
                        type="button"
                        onClick={() => setExpanded(isOpen ? undefined : entry.id)}
                        className="flex w-full items-start justify-between gap-3 px-3 py-2 text-left"
                      >
                        <span className="min-w-0">
                          <span className={cx('font-mono text-[10px] uppercase tracking-wider', KIND_TONE[entry.kind])}>
                            {KIND_LABEL[entry.kind]}
                          </span>
                          <span className="mt-0.5 block truncate text-xs text-mist-200">{entry.title}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-mist-700">
                          {new Date(entry.at).toLocaleTimeString()}
                        </span>
                      </button>
                      {isOpen ? (
                        <pre className="max-h-[42vh] overflow-auto border-t border-ink-700 bg-ink-950/70 px-3 py-2 font-mono text-[11px] leading-relaxed text-mist-300">
                          {stringify(entry.data)}
                        </pre>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <footer className="border-t border-ink-700 px-4 py-2 font-mono text-[10px] text-mist-700">
            live payloads · nothing is fabricated for display
          </footer>
        </aside>
      ) : null}
    </>
  );
}
