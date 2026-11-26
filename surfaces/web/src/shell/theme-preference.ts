import { useCallback, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";

export const SCHEME_STORAGE_KEY = "inhuman.scheme";

/** Read the persisted color-scheme preference from storage, falling back to OS default. */
export function readThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const saved = window.localStorage.getItem(SCHEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Private browsing or blocked storage keeps the OS preference active.
  }
  return "system";
}

/** Apply a theme preference to the root document element and persist it in localStorage. */
export function applyThemePreference(preference: ThemePreference): void {
  if (typeof document !== "undefined") {
    if (preference === "system") {
      delete document.documentElement.dataset.scheme;
    } else {
      document.documentElement.dataset.scheme = preference;
    }
  }
  if (typeof window !== "undefined") {
    try {
      if (preference === "system") {
        window.localStorage.removeItem(SCHEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(SCHEME_STORAGE_KEY, preference);
      }
    } catch {
      // Ignore storage write failures when disk quota or privacy mode rejects persistence.
    }
  }
}

/** Manage the persisted light/dark/system color-scheme override inside React state. */
export function useThemePreference(): readonly [ThemePreference, (next: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference());
  const update = useCallback((next: ThemePreference) => {
    applyThemePreference(next);
    setPreference(next);
  }, []);
  return [preference, update] as const;
}
