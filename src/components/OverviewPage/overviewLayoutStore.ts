import { useEffect, useSyncExternalStore } from "react";

/** Remembered block order for the Overview page (per browser). */
const STORAGE_KEY = "sparkdash.overviewLayout.v1";
const listeners = new Set<() => void>();
let saved: string[] | null = load();
let mounted = 0;

function load(): string[] | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    return null;
  }
}

function notify() {
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function saveOverviewLayout(next: string[]) {
  saved = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: order still holds for this session */
  }
  notify();
}

export function resetOverviewLayout() {
  saved = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  notify();
}

export function useOverviewLayout(): string[] | null {
  return useSyncExternalStore(subscribe, () => saved);
}

/** Marks the Overview layout as on screen (so the top bar's Reset order targets it). */
export function useRegisterOverviewLayout() {
  useEffect(() => {
    mounted += 1;
    notify();
    return () => {
      mounted -= 1;
      notify();
    };
  }, []);
}

export function useOverviewLayoutMounted(): boolean {
  return useSyncExternalStore(subscribe, () => mounted > 0);
}

/** Saved order first (for blocks that still exist), then new blocks in their default position. */
export function reconcileOrder(defaults: readonly string[], saved: readonly string[] | null): string[] {
  if (!saved) return [...defaults];
  const known = new Set(defaults);
  const out = saved.filter((id, i) => known.has(id) && saved.indexOf(id) === i);
  defaults.forEach((id, i) => {
    if (out.includes(id)) return;
    // Insert after the nearest default predecessor already placed, else at the front.
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.indexOf(defaults[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    out.splice(at, 0, id);
  });
  return out;
}
