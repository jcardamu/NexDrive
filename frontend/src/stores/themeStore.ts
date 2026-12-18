import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark' | 'system';

const STORAGE_KEY = 'nexdrive_theme';

function resolveEffectiveDark(mode: ThemeMode): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

export function applyThemeToDom(mode: ThemeMode): void {
  if (typeof document === 'undefined') return;
  const isDark = resolveEffectiveDark(mode);
  document.documentElement.classList.toggle('dark', isDark);
}

interface ThemeState {
  mode: ThemeMode;
  setMode: (mode: ThemeMode) => void;
  cycleMode: () => void;
}

const initialMode: ThemeMode = (() => {
  if (typeof window === 'undefined') return 'system';
  const stored = window.localStorage.getItem(STORAGE_KEY);
  if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  return 'system';
})();

export const useThemeStore = create<ThemeState>((set, get) => ({
  mode: initialMode,
  setMode: (mode) => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY, mode);
    }
    applyThemeToDom(mode);
    set({ mode });
  },
  cycleMode: () => {
    const order: ThemeMode[] = ['light', 'dark', 'system'];
    const current = get().mode;
    const next = order[(order.indexOf(current) + 1) % order.length];
    get().setMode(next);
  },
}));
