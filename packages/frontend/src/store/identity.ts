/**
 * Identity key store.
 *
 * The derived key set contains the X25519 secret and the two secp256k1 stealth
 * scalars, so it is *not* written to localStorage (which survives reboots and is
 * shared across tabs). sessionStorage keeps it for the tab's lifetime so a page
 * refresh does not force another wallet signature, and the "Forget keys" button
 * wipes it immediately. A production build would keep it in memory only, or in a
 * WebCrypto-encrypted vault unlocked by a passphrase.
 */

import type { IdentityKeys } from '@shadow-bazaar/shared-crypto';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

interface IdentityState {
  /** Wallet address the keys were derived for. */
  owner?: string;
  /** Chain id used in the derivation salt. */
  chainId?: number;
  keys?: IdentityKeys;
  setKeys: (owner: string, chainId: number, keys: IdentityKeys) => void;
  forget: () => void;
}

export const useIdentityStore = create<IdentityState>()(
  persist(
    (set) => ({
      setKeys: (owner, chainId, keys) => set({ owner, chainId, keys }),
      forget: () => set({ owner: undefined, chainId: undefined, keys: undefined }),
    }),
    {
      name: 'shadowbazaar.identity',
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({ owner: state.owner, chainId: state.chainId, keys: state.keys }),
    },
  ),
);
