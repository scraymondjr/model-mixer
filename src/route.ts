// Tiny pathname store for the Chat / Scoreboard toggle. Uses useSyncExternalStore (no useEffect):
// the browser's popstate listener lives in subscribe(), so Back/Forward keep the view in sync.
import { useSyncExternalStore } from "react";

export type View = "chat" | "scoreboard";
const listeners = new Set<() => void>();

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  if (listeners.size === 1) window.addEventListener("popstate", notify);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) window.removeEventListener("popstate", notify);
  };
};
function notify() {
  listeners.forEach((l) => l());
}
const snapshot = (): View => (window.location.pathname.replace(/\/+$/, "") === "/scoreboard" ? "scoreboard" : "chat");

export const useView = (): View => useSyncExternalStore(subscribe, snapshot, () => "chat");

export function navigate(view: View) {
  const path = view === "scoreboard" ? "/scoreboard" : "/";
  if (window.location.pathname !== path) window.history.pushState(null, "", path);
  notify();
}
