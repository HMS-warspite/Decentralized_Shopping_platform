/**
 * Small UI kit. Deliberately dependency-free: the whole design system is a
 * dozen components over the Tailwind tokens in `index.css`, so pages stay
 * readable and the bundle stays small.
 */

import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useCallback, useState } from 'react';

import { copyText, shortHash } from '@/lib/format';

/** Join class names, dropping falsy entries. */
export function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

export function Panel({
  children,
  className,
  hover = false,
}: {
  children?: ReactNode;
  className?: string;
  hover?: boolean;
}) {
  return <div className={cx('panel', hover && 'panel-hover', className)}>{children}</div>;
}

export function SectionTitle({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="mb-3 flex items-end justify-between gap-4">
      <div>
        <h2 className="text-sm font-semibold tracking-tight text-mist-100">{title}</h2>
        {hint ? <p className="mt-0.5 text-xs text-mist-500">{hint}</p> : null}
      </div>
      {action}
    </div>
  );
}

export type Tone = 'neutral' | 'info' | 'good' | 'warn' | 'bad' | 'accent';

const TONE_CLASS: Record<Tone, string> = {
  neutral: 'bg-ink-700/60 text-mist-300 ring-1 ring-inset ring-ink-600',
  info: 'bg-sky-400/10 text-sky-300 ring-1 ring-inset ring-sky-400/30',
  good: 'bg-emerald-400/10 text-emerald-300 ring-1 ring-inset ring-emerald-400/30',
  warn: 'bg-amber-400/10 text-amber-300 ring-1 ring-inset ring-amber-400/30',
  bad: 'bg-rose-500/10 text-rose-300 ring-1 ring-inset ring-rose-500/30',
  accent: 'bg-cyan-400/10 text-cyan-300 ring-1 ring-inset ring-cyan-400/30',
};

export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={cx('chip', TONE_CLASS[tone])}>{children}</span>;
}

type ButtonVariant = 'primary' | 'ghost' | 'danger';

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: 'btn-primary',
  ghost: 'btn-ghost',
  danger: 'btn-danger',
};

export function Button({
  variant = 'ghost',
  loading = false,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; loading?: boolean }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || loading}
      className={cx(VARIANT_CLASS[variant], className)}
    >
      {loading ? <Spinner size={13} /> : null}
      {children}
    </button>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <span
      className="inline-block animate-spin rounded-full border-2 border-current border-t-transparent align-[-2px]"
      style={{ width: size, height: size }}
      aria-hidden
    />
  );
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx('block', className)}>
      <span className="label">{label}</span>
      <div className="mt-1.5">{children}</div>
      {hint ? <p className="mt-1 text-[11px] leading-relaxed text-mist-700">{hint}</p> : null}
    </label>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="rounded-lg border border-ink-700/70 bg-ink-900/60 px-3 py-2">
      <div className="label">{label}</div>
      <div className="mt-1 font-mono text-sm text-mist-100">{value}</div>
      {hint ? <div className="mt-0.5 text-[11px] text-mist-700">{hint}</div> : null}
    </div>
  );
}

/** Monospace value with click-to-copy. */
export function Copyable({
  value,
  display,
  className,
}: {
  value: string;
  display?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const onCopy = useCallback(async () => {
    if (await copyText(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    }
  }, [value]);

  return (
    <button
      type="button"
      onClick={onCopy}
      title={value}
      className={cx(
        'group inline-flex items-center gap-1.5 rounded font-mono text-[12px] text-mist-300 hover:text-mist-100',
        className,
      )}
    >
      <span>{display ?? shortHash(value)}</span>
      <span className="text-[10px] text-mist-700 group-hover:text-neon-cyan">
        {copied ? 'copied' : 'copy'}
      </span>
    </button>
  );
}

export function ProgressBar({ percent, phase, detail }: { percent: number; phase?: string; detail?: string }) {
  return (
    <div className="w-full">
      <div className="mb-1 flex items-center justify-between text-[11px] text-mist-500">
        <span>{phase ?? 'working…'}</span>
        <span className="font-mono">{Math.round(percent)}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-700">
        <div
          className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-violet-400 transition-[width] duration-300"
          style={{ width: `${Math.max(3, Math.min(100, percent))}%` }}
        />
      </div>
      {detail ? <p className="mt-1 font-mono text-[10px] text-mist-700">{detail}</p> : null}
    </div>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-dashed border-ink-600 px-6 py-10 text-center">
      <p className="text-sm text-mist-300">{title}</p>
      {hint ? <p className="mt-1 text-xs text-mist-700">{hint}</p> : null}
    </div>
  );
}

export function Note({
  tone = 'info',
  title,
  children,
}: {
  tone?: Tone;
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className={cx('rounded-lg px-3 py-2.5 text-[12px] leading-relaxed', TONE_CLASS[tone])}>
      {title ? <div className="mb-0.5 font-semibold">{title}</div> : null}
      {children}
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 'max-w-2xl',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  width?: string;
}) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-sm">
      <div className={cx('panel my-10 w-full animate-fade-up p-5', width)}>
        <div className="mb-4 flex items-start justify-between gap-4">
          <h3 className="text-sm font-semibold text-mist-100">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 text-mist-500 hover:text-mist-100"
            aria-label="close"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string; count?: number }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="inline-flex rounded-lg border border-ink-700 bg-ink-900 p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={cx(
            'rounded-[6px] px-3 py-1.5 text-xs font-medium transition-colors',
            value === option.value
              ? 'bg-ink-700 text-mist-100'
              : 'text-mist-500 hover:text-mist-300',
          )}
        >
          {option.label}
          {option.count !== undefined ? (
            <span className="ml-1.5 font-mono text-[10px] text-mist-500">{option.count}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
