/**
 * `/` — dual-track marketplace.
 *
 * Everything visible is chain-derived: price/stock from `ShadowBazaarCore`, `R`
 * and the collateral ratio from `ReputationEngine`, the card copy from the IPFS
 * metadata document.
 */

import { useMemo, useState } from 'react';

import { ProductCard } from '@/components/ProductCard';
import { Button, Empty, Note, Panel, SectionTitle, Stat, Tabs } from '@/components/ui';
import { useProductMetadata, useProducts, useSellerStats, useTreeSummary } from '@/hooks/useProtocolData';
import { formatEth } from '@/lib/format';
import type { ProductType } from '@/lib/protocol';

type Filter = 'all' | ProductType;

export function MarketplacePage() {
  const { products, isLoading, refetch } = useProducts();
  const metadata = useProductMetadata(products);
  const stats = useSellerStats(products.map((product) => product.seller));
  const { data: treeRoot } = useTreeSummary();

  const [filter, setFilter] = useState<Filter>('all');

  const visible = useMemo(
    () => products.filter((product) => (filter === 'all' ? true : product.type === filter)),
    [products, filter],
  );

  const counts = useMemo(
    () => ({
      all: products.length,
      physical: products.filter((product) => product.type === 'physical').length,
      digital: products.filter((product) => product.type === 'digital').length,
    }),
    [products],
  );

  const cheapest = products.reduce<bigint | undefined>(
    (min, product) => (min === undefined || product.price < min ? product.price : min),
    undefined,
  );

  return (
    <div className="space-y-6">
      <section className="grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <Panel className="relative overflow-hidden p-6">
          <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_85%_-20%,rgba(34,211,238,0.16),transparent_55%)]" />
          <div className="relative">
            <p className="label text-neon-cyan">zero-commission privacy marketplace</p>
            <h1 className="mt-2 max-w-xl text-2xl font-semibold leading-tight tracking-tight text-mist-100">
              Buy and sell without exposing who you are, what you bought, or how much you paid.
            </h1>
            <p className="mt-3 max-w-xl text-[13px] leading-relaxed text-mist-500">
              Payments settle to one-time EIP-5564 stealth addresses. Digital goods ship as an
              encrypted binary merkle tree that the buyer can verify node-by-node, with an on-chain
              fraud proof if the seller lies. Reviews are Groth16 proofs — no wallet, no address, no
              link to the purchase.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => refetch()}>
                Refresh feed
              </Button>
              <span className="inline-flex items-center rounded-lg px-2 font-mono text-[11px] text-mist-700">
                tree root {treeRoot ? `0x${(treeRoot as bigint).toString(16).slice(0, 12)}…` : '—'}
              </span>
            </div>
          </div>
        </Panel>

        <div className="grid grid-cols-2 gap-3">
          <Stat label="listings" value={counts.all} hint={`${counts.physical} physical · ${counts.digital} digital`} />
          <Stat label="cheapest" value={cheapest !== undefined ? `${formatEth(cheapest)} ETH` : '—'} hint="price floor" />
          <Stat label="commission" value="0%" hint="no fee recipient anywhere" />
          <Stat
            label="collateral floor"
            value="20%"
            hint="R ≥ 207 saturates the curve"
          />
        </div>
      </section>

      <section>
        <SectionTitle
          title="Listings"
          hint="Badges show the seller's live reputation and the collateral the curve demands right now."
          action={
            <Tabs
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All', count: counts.all },
                { value: 'physical', label: 'Physical', count: counts.physical },
                { value: 'digital', label: 'Digital', count: counts.digital },
              ]}
            />
          }
        />

        {isLoading ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="panel h-64 animate-pulse bg-ink-850/60" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <Empty
            title="No listings yet"
            hint="List something on /sell — the demo works entirely offline against the local chain."
          />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {visible.map((product) => (
              <ProductCard
                key={product.id.toString()}
                product={product}
                metadata={metadata[product.id.toString()]}
                stats={stats[product.seller.toLowerCase()]}
              />
            ))}
          </div>
        )}
      </section>

      <Note tone="neutral" title="How the collateral pill is computed">
        <span className="font-mono">
          rate(R) = max(2000, 10000 · (1 − 0.15 · ln(1+R))) bps
        </span>{' '}
        — a brand-new seller locks 100%, a veteran with R=150 locks ~24.7%. The seller&apos;s deposit
        is snapshotted when the order is created, so reputation farming cannot lower the collateral
        on an order that already exists.
      </Note>
    </div>
  );
}
