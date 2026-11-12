import { create } from "zustand";

/** A short, transient in-app notice for something the app refused to do on the user's
 * behalf — today only a pairing code pasted where it does not belong (attack-security M2).
 * One at a time; it clears itself. Per window, like every other piece of view state. */
interface NoticeState {
  text: string | null;
  show(text: string): void;
  clear(): void;
}

let timer: ReturnType<typeof setTimeout> | null = null;

/** How long a notice stays up. */
export const NOTICE_MS = 6000;

export const useNotice = create<NoticeState>((set) => ({
  text: null,
  show(text) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => set({ text: null }), NOTICE_MS);
    set({ text });
  },
  clear() {
    if (timer) clearTimeout(timer);
    timer = null;
    set({ text: null });
  },
}));

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
