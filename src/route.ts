// Tiny pathname store for the Chat / Scoreboard toggle. Uses useSyncExternalStore (no useEffect):
// the browser's popstate listener lives in subscribe(), so Back/Forward keep the view in sync.
import { useSyncExternalStore } from "react";

export type View = "chat" | "scoreboard" | "workspace";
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
const snapshot = (): View => {
  const p = window.location.pathname.replace(/\/+$/, "");
  return p === "/scoreboard" ? "scoreboard" : p === "/workspace" ? "workspace" : "chat";
};

export const useView = (): View => useSyncExternalStore(subscribe, snapshot, () => "chat");

export function navigate(view: View) {
  const path = view === "scoreboard" ? "/scoreboard" : view === "workspace" ? "/workspace" : "/";
  if (window.location.pathname !== path) window.history.pushState(null, "", path);
  notify();
}
