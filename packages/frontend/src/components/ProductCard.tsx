/**
 * Product card for the marketplace grid.
 *
 * The two pills on the right are the point of the whole reputation system: `R`
 * is the seller's live score and the second pill is the collateral ratio the
 * curve currently demands — both read from `ReputationEngine`, not hardcoded.
 */

import { Link } from 'react-router-dom';

import { formatBps, formatEth } from '@/lib/format';
import type { ProductMetadata } from '@/lib/bmtTypes';
import type { ProductView } from '@/lib/protocol';
import { Pill } from '@/components/ui';

export function ProductCard({
  product,
  metadata,
  stats,
}: {
  product: ProductView;
  metadata?: ProductMetadata;
  stats?: { reputation: bigint; collateralBps: number };
}) {
  const name = metadata?.name ?? `Product #${product.id}`;
  const description = metadata?.description ?? 'Metadata unavailable';
  const reputation = stats?.reputation ?? 0n;
  const bps = stats?.collateralBps ?? 10_000;

  return (
    <Link
      to={`/product/${product.id}`}
      className="panel panel-hover group flex flex-col overflow-hidden"
    >
      <div className="relative h-32 w-full overflow-hidden border-b border-ink-700/70 bg-ink-900">
        {metadata?.image ? (
          <img src={metadata.image} alt={name} className="h-full w-full object-cover opacity-90" />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-[radial-gradient(circle_at_30%_20%,rgba(34,211,238,0.14),transparent_55%),radial-gradient(circle_at_75%_70%,rgba(167,139,250,0.14),transparent_55%)]">
            <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-mist-700">
              {product.type === 'digital' ? 'encrypted payload' : 'physical goods'}
            </span>
          </div>
        )}
        <div className="absolute left-2 top-2 flex gap-1.5">
          <Pill tone={product.type === 'digital' ? 'accent' : 'neutral'}>
            {product.type === 'digital' ? 'DIGITAL' : 'PHYSICAL'}
          </Pill>
          {!product.isActive ? <Pill tone="bad">inactive</Pill> : null}
        </div>
        {product.stock === 0n ? (
          <div className="absolute right-2 top-2">
            <Pill tone="warn">sold out</Pill>
          </div>
        ) : null}
      </div>

      <div className="flex flex-1 flex-col gap-3 p-3.5">
        <div>
          <h3 className="truncate text-sm font-medium text-mist-100 group-hover:text-white">{name}</h3>
          <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-mist-500">{description}</p>
        </div>

        <div className="mt-auto flex items-end justify-between gap-2">
          <div>
            <div className="font-mono text-base text-mist-100">{formatEth(product.price)} ETH</div>
            <div className="mt-0.5 font-mono text-[10px] text-mist-700">
              stock {product.stock.toString()} · d_B {product.type === 'physical' ? '25%' : '0%'}
            </div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <Pill tone={reputation >= 100n ? 'good' : reputation > 0n ? 'info' : 'neutral'}>
              R {reputation.toString()}
            </Pill>
            <Pill tone={bps <= 2_500 ? 'good' : bps <= 6_000 ? 'info' : 'warn'}>
              {formatBps(bps)} collateral
            </Pill>
          </div>
        </div>
      </div>
    </Link>
  );
}
