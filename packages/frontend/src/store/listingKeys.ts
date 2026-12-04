/**
 * Seller-side symmetric keys, kept for the tab's lifetime.
 *
 * `revealDigitalKey` needs the exact key that produced the committed `keyHash`.
 * The listing flow stores it here (sessionStorage) so the seller can reveal it
 * from the orders console without re-uploading the file. A production build
 * would keep it in an encrypted local vault instead — but it must never leave
 * the browser before the reveal.
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export interface ListingKey {
  key: string;
  fileName: string;
  keyHash: string;
}

interface ListingKeyState {
  byProduct: Record<string, ListingKey>;
  remember: (productId: string, value: ListingKey) => void;
  forget: (productId: string) => void;
}

export const useListingKeys = create<ListingKeyState>()(
  persist(
    (set) => ({
      byProduct: {},
      remember: (productId, value) =>
        set((state) => ({ byProduct: { ...state.byProduct, [productId]: value } })),
      forget: (productId) =>
        set((state) => {
          const next = { ...state.byProduct };
          delete next[productId];
          return { byProduct: next };
        }),
    }),
    {
      name: 'shadowbazaar.listing-keys',
      storage: createJSONStorage(() => sessionStorage),
    },
  ),
);
