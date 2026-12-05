/**
 * Transient UI notices (wallet reset, relay failures).
 *
 * Kept separate from the inspector: this is a single banner the user must see,
 * not a log entry they might scroll past.
 */

import { create } from 'zustand';

export type NoticeTone = 'info' | 'warn' | 'bad';

interface NoticeState {
  message?: string;
  tone: NoticeTone;
  /** Bumped on every push so the banner can restart its timer. */
  seq: number;
  push: (message: string, tone?: NoticeTone) => void;
  clear: () => void;
}

export const useNotice = create<NoticeState>((set) => ({
  message: undefined,
  tone: 'info',
  seq: 0,
  push: (message, tone = 'warn') =>
    set((state) => ({ message, tone, seq: state.seq + 1 })),
  clear: () => set({ message: undefined }),
}));

/** Non-hook access for callbacks outside React. */
export function pushNotice(message: string, tone: NoticeTone = 'warn'): void {
  useNotice.getState().push(message, tone);
}
