/**
 * Read models for the marketplace.
 *
 * All reads go through `useReadContracts` so a page with 20 products costs one
 * multicall instead of 20 round-trips. Metadata (IPFS JSON) is fetched in a
 * separate `useQuery` because it is not on-chain.
 */

import type { Address } from 'viem';
import { useQuery } from '@tanstack/react-query';
import { useReadContract, useReadContracts } from 'wagmi';

import { publicClient, TARGET_CHAIN } from '@/config/chain';
import { REFETCH_INTERVAL } from '@/config/constants';
import { CORE_ABI, CORE_ADDRESS, ENGINE_ABI, ENGINE_ADDRESS, TREE_ABI, TREE_ADDRESS } from '@/config/contracts';
import { fetchProductMetadata } from '@/services/ipfsService';
import { normalizeOrder, normalizeProduct, type OrderView, type ProductView } from '@/lib/protocol';
import type { ProductMetadata } from '@/lib/bmtTypes';

/** Shape returned by `useProducts` (explicit so TS can name the type). */
export interface ProductsResult {
  products: ProductView[];
  isLoading: boolean;
  refetch: () => void;
  count: number;
}

/** Every product ever listed, newest id last. */
export function useProducts(): ProductsResult {
  const { data: nextId } = useReadContract({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    functionName: 'nextProductId',
    query: { refetchInterval: REFETCH_INTERVAL },
  });

  // ids start at 1 (`productId = nextProductId++`), so the valid range is
  // 1 .. nextId-1. Iterating from 0 would call `getProduct(0)` every poll and
  // revert with UnknownProduct forever.
  const count = Math.max(0, Number((nextId as bigint | undefined) ?? 1n) - 1);
  const contracts = Array.from({ length: count }, (_, index) => ({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    functionName: 'getProduct' as const,
    args: [BigInt(index + 1)] as const,
  }));

  const { data, isLoading, refetch } = useReadContracts({
    contracts,
    query: { enabled: count > 0, refetchInterval: REFETCH_INTERVAL },
  });

  const products: ProductView[] = (data ?? [])
    .map((entry) => entry.result)
    .filter((result): result is Record<string, unknown> => Boolean(result))
    .map((result) => normalizeProduct(result as Record<string, unknown>));

  return {
    products,
    isLoading: isLoading && count > 0,
    refetch: () => {
      void refetch();
    },
    count,
  };
}

/** Metadata documents for a set of products, keyed by product id. */
export function useProductMetadata(products: ProductView[]) {
  const cids = products.map((product) => product.metadataCID).filter(Boolean);

  const query = useQuery({
    queryKey: ['product-metadata', cids],
    enabled: cids.length > 0,
    staleTime: 60_000,
    queryFn: async () => {
      const entries = await Promise.all(
        products.map(async (product) => {
          const metadata = await fetchProductMetadata(product.metadataCID);
          return [product.id.toString(), metadata] as const;
        }),
      );
      return Object.fromEntries(entries) as Record<string, ProductMetadata | undefined>;
    },
  });

  return query.data ?? {};
}

/** A single product plus its metadata. */
export function useProduct(productId: bigint | undefined) {
  const { data, isLoading, refetch } = useReadContract({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    functionName: 'getProduct',
    args: productId !== undefined ? [productId] : undefined,
    query: { enabled: productId !== undefined, refetchInterval: REFETCH_INTERVAL },
  });

  const product = data ? normalizeProduct(data as Record<string, unknown>) : undefined;

  const metadata = useQuery({
    queryKey: ['product-metadata', product?.metadataCID],
    enabled: Boolean(product?.metadataCID),
    staleTime: 60_000,
    queryFn: () => fetchProductMetadata(product!.metadataCID),
  });

  return { product, metadata: metadata.data, isLoading, refetch };
}

/** Reputation + collateral ratio for a batch of sellers. */
export function useSellerStats(sellers: Address[]) {
  const unique = Array.from(new Set(sellers.filter(Boolean)));

  const { data } = useReadContracts({
    contracts: unique.flatMap((seller) => [
      {
        address: ENGINE_ADDRESS,
        abi: ENGINE_ABI,
        functionName: 'reputationScore' as const,
        args: [seller] as const,
      },
      {
        address: ENGINE_ADDRESS,
        abi: ENGINE_ABI,
        functionName: 'collateralBps' as const,
        args: [seller] as const,
      },
    ]),
    query: { enabled: unique.length > 0, refetchInterval: REFETCH_INTERVAL },
  });

  const stats: Record<string, { reputation: bigint; collateralBps: number }> = {};
  unique.forEach((seller, index) => {
    const reputation = data?.[index * 2]?.result as bigint | undefined;
    const bps = data?.[index * 2 + 1]?.result as bigint | undefined;
    stats[seller.toLowerCase()] = {
      reputation: reputation ?? 0n,
      collateralBps: Number(bps ?? 10_000n),
    };
  });

  return stats;
}

/** Shape returned by `useOrders` (explicit so TS can name the type). */
export interface OrdersResult {
  all: OrderView[];
  mine: OrderView[];
  isLoading: boolean;
  refetch: () => void;
}

/** Orders where `account` is buyer or seller. */
export function useOrders(account: Address | undefined): OrdersResult {
  const { data: nextId } = useReadContract({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    functionName: 'nextOrderId',
    query: { refetchInterval: REFETCH_INTERVAL },
  });

  // Same 1-indexed range as products: orders live in 1 .. nextOrderId-1.
  const count = Math.max(0, Number((nextId as bigint | undefined) ?? 1n) - 1);
  const contracts = Array.from({ length: count }, (_, index) => ({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    functionName: 'getOrder' as const,
    args: [BigInt(index + 1)] as const,
  }));

  const { data, isLoading, refetch } = useReadContracts({
    contracts,
    query: { enabled: count > 0, refetchInterval: REFETCH_INTERVAL },
  });

  const all: OrderView[] = (data ?? [])
    .map((entry) => entry.result)
    .filter((result): result is Record<string, unknown> => Boolean(result))
    .map((result) => normalizeOrder(result as Record<string, unknown>));

  const mine = account
    ? all.filter(
        (order) =>
          order.buyer.toLowerCase() === account.toLowerCase() ||
          order.seller.toLowerCase() === account.toLowerCase(),
      )
    : [];

  return {
    all,
    mine,
    isLoading: isLoading && count > 0,
    refetch: () => {
      void refetch();
    },
  };
}

/** Anonymous reviews for a product, read straight from the event log. */
export interface ReviewFeedItem {
  productId: bigint;
  seller: Address;
  nullifierHash: bigint;
  rating: number;
  reviewCid: string;
  blockNumber: bigint;
}

export function useReviews(productId: bigint | undefined) {
  return useQuery({
    queryKey: ['reviews', productId?.toString()],
    enabled: productId !== undefined,
    staleTime: 15_000,
    queryFn: async (): Promise<ReviewFeedItem[]> => {
      const logs = await publicClient.getLogs({
        address: CORE_ADDRESS,
        event: {
          type: 'event',
          name: 'AnonymousReviewSubmitted',
          inputs: [
            { name: 'productId', type: 'uint256', indexed: true },
            { name: 'seller', type: 'address', indexed: true },
            { name: 'nullifierHash', type: 'uint256', indexed: false },
            { name: 'rating', type: 'uint8', indexed: false },
            { name: 'reviewCid', type: 'string', indexed: false },
          ],
        },
        args: { productId },
        fromBlock: 0n,
        toBlock: 'latest',
      });

      return logs.map((log) => ({
        productId: (log.args.productId ?? 0n) as bigint,
        seller: (log.args.seller ?? '0x') as Address,
        nullifierHash: (log.args.nullifierHash ?? 0n) as bigint,
        rating: Number(log.args.rating ?? 0),
        reviewCid: (log.args.reviewCid ?? '') as string,
        blockNumber: log.blockNumber ?? 0n,
      }));
    },
  });
}

/** Latest tree root, used to show "N commitments anchored". */
export function useTreeSummary() {
  return useReadContract({
    address: TREE_ADDRESS,
    abi: TREE_ABI,
    functionName: 'getLastRoot',
    query: { refetchInterval: REFETCH_INTERVAL },
  });
}

/** Orders that need the connected account to do something. */
export function actionableCount(orders: OrderView[], account: Address | undefined): number {
  if (!account) return 0;
  const me = account.toLowerCase();

  return orders.filter((order) => {
    if (order.status === 'Paid' && order.seller.toLowerCase() === me) return true;
    if (order.status === 'Accepted' && order.seller.toLowerCase() === me) return true;
    if (order.status === 'Accepted' && order.buyer.toLowerCase() === me) return true;
    if (order.status === 'Shipped' && order.buyer.toLowerCase() === me) return true;
    if (order.status === 'KeyRevealed' && order.buyer.toLowerCase() === me) return true;
    return false;
  }).length;
}

/** Chain id used for EIP-712 / identity derivations. */
export const IDENTITY_CHAIN_ID = TARGET_CHAIN.id;
