/**
 * Crypto Inspector store.
 *
 * Every page pushes the *real* payload it just produced (ECIES envelope, BMT
 * report, Groth16 proof, EIP-712 digest …) and the floating drawer renders it.
 * This is the project's "show your work" panel: nothing here is fabricated for
 * display, it is the same object that went over the wire.
 */

import { create } from 'zustand';

export type InspectorKind =
  | 'collateral'
  | 'ecies'
  | 'fairswap'
  | 'groth16'
  | 'stealth'
  | 'eip712'
  | 'relay'
  | 'note';

export interface InspectorEntry {
  id: string;
  kind: InspectorKind;
  title: string;
  /** Unix ms. */
  at: number;
  /** JSON-serialisable payload (bigints already stringified by the caller). */
  data: unknown;
}

interface InspectorState {
  entries: InspectorEntry[];
  open: boolean;
  /** Unread entries since the drawer was last opened. */
  unseen: number;
  push: (kind: InspectorKind, title: string, data: unknown) => void;
  clear: () => void;
  setOpen: (open: boolean) => void;
}

/** Keep the log short: it is a live feed, not an audit trail. */
const MAX_ENTRIES = 40;

let counter = 0;

export const useInspector = create<InspectorState>((set) => ({
  entries: [],
  open: false,
  unseen: 0,

  push: (kind, title, data) =>
    set((state) => {
      const entry: InspectorEntry = {
        id: `insp-${(counter += 1)}`,
        kind,
        title,
        at: Date.now(),
        data,
      };
      return {
        entries: [entry, ...state.entries].slice(0, MAX_ENTRIES),
        unseen: state.open ? 0 : state.unseen + 1,
      };
    }),

  clear: () => set({ entries: [], unseen: 0 }),

  setOpen: (open) => set({ open, unseen: open ? 0 : 0 }),
}));

/** Non-hook access for event handlers and the worker callbacks. */
export const pushInspection = useInspector.getState().push;
