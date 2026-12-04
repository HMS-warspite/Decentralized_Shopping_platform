import { Suspense, lazy } from 'react';
import { Route, Routes } from 'react-router-dom';

import { CryptoInspectorDrawer } from '@/components/CryptoInspectorDrawer';
import { Layout } from '@/components/Layout';
import { Spinner } from '@/components/ui';

/**
 * Route-level code splitting.
 *
 * The crypto pages pull in `circomlibjs` (Poseidon) and the whole wallet stack;
 * loading all of that before the marketplace paints costs seconds on a cold
 * cache. Each page is fetched on first navigation instead, and the worker — the
 * only place snarkjs lives — is never part of the initial graph at all.
 */
const MarketplacePage = lazy(() =>
  import('@/pages/MarketplacePage').then((module) => ({ default: module.MarketplacePage })),
);
const ListProductPage = lazy(() =>
  import('@/pages/ListProductPage').then((module) => ({ default: module.ListProductPage })),
);
const ProductDetailPage = lazy(() =>
  import('@/pages/ProductDetailPage').then((module) => ({ default: module.ProductDetailPage })),
);
const OrdersConsolePage = lazy(() =>
  import('@/pages/OrdersConsolePage').then((module) => ({ default: module.OrdersConsolePage })),
);
const AnonymousReviewPage = lazy(() =>
  import('@/pages/AnonymousReviewPage').then((module) => ({ default: module.AnonymousReviewPage })),
);
const StealthVaultPage = lazy(() =>
  import('@/pages/StealthVaultPage').then((module) => ({ default: module.StealthVaultPage })),
);

function PageFallback() {
  return (
    <div className="flex min-h-[40vh] items-center justify-center gap-3 text-mist-500">
      <Spinner size={16} />
      <span className="font-mono text-[11px]">loading module…</span>
    </div>
  );
}

function NotFound() {
  return (
    <div className="panel p-8 text-center">
      <p className="font-mono text-[11px] uppercase tracking-[0.3em] text-mist-700">404</p>
      <p className="mt-2 text-sm text-mist-300">No such page.</p>
    </div>
  );
}

/**
 * Routed app shell. The Crypto Inspector lives outside the layout so it survives
 * navigation and can be opened from any page.
 */
export function App() {
  return (
    <>
      <Routes>
        <Route element={<Layout />}>
          <Route
            index
            element={
              <Suspense fallback={<PageFallback />}>
                <MarketplacePage />
              </Suspense>
            }
          />
          <Route
            path="sell"
            element={
              <Suspense fallback={<PageFallback />}>
                <ListProductPage />
              </Suspense>
            }
          />
          <Route
            path="product/:id"
            element={
              <Suspense fallback={<PageFallback />}>
                <ProductDetailPage />
              </Suspense>
            }
          />
          <Route
            path="orders"
            element={
              <Suspense fallback={<PageFallback />}>
                <OrdersConsolePage />
              </Suspense>
            }
          />
          <Route
            path="zk-review"
            element={
              <Suspense fallback={<PageFallback />}>
                <AnonymousReviewPage />
              </Suspense>
            }
          />
          <Route
            path="stealth-vault"
            element={
              <Suspense fallback={<PageFallback />}>
                <StealthVaultPage />
              </Suspense>
            }
          />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
      <CryptoInspectorDrawer />
    </>
  );
}
