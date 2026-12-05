/**
 * Seller-side symmetric keys.
 *
 * `revealDigitalKey` needs the exact key that produced the committed `keyHash`.
 * The listing flow stores it here so the seller can reveal it from the orders
 * console without re-uploading the file.
 *
 * Storage choice: `localStorage`, namespaced by `chainId:core:productId`.
 * A session-only store lost the key on refresh — the seller could then never
 * reveal it and the buyer could never decrypt — while the key is worthless to
 * anyone who does not also control the seller's wallet, because the reveal
 * transaction is what authorises it. Entries stay explicitly deletable.
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { TARGET_CHAIN_ID } from '@/config/chain';
import { CORE_ADDRESS } from '@/config/contracts';

export interface ListingKey {
  key: string;
  fileName: string;
  keyHash: string;
}

/**
 * Namespaced storage id.
 *
 * Without the chain + core prefix a key saved against a local Hardhat deployment
 * would shadow the same product id on Sepolia, and `revealDigitalKey` would
 * revert with `InvalidDigitalKey`.
 */
export function listingKeyId(productId: bigint | string | number): string {
  return `${TARGET_CHAIN_ID}:${CORE_ADDRESS.toLowerCase()}:${productId.toString()}`;
}

interface ListingKeyState {
  byProduct: Record<string, ListingKey>;
  remember: (id: string, value: ListingKey) => void;
  forget: (id: string) => void;
  clear: () => void;
}

export const useListingKeys = create<ListingKeyState>()(
  persist(
    (set) => ({
      byProduct: {},
      remember: (id, value) =>
        set((state) => ({ byProduct: { ...state.byProduct, [id]: value } })),
      forget: (id) =>
        set((state) => {
          const next = { ...state.byProduct };
          delete next[id];
          return { byProduct: next };
        }),
      clear: () => set({ byProduct: {} }),
    }),
    {
      name: 'shadowbazaar.listing-keys',
      storage: createJSONStorage(() => localStorage),
    },
  ),
);
