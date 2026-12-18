import { create } from 'zustand';
import type { AuthResponse, SystemStatus, User } from '@/types/api';

export const SESSION_EXPIRED_MESSAGE =
  'Tu sesión diaria ha caducado o ha sido revocada por seguridad. Inicia sesión de nuevo.';

interface AuthState {
  user: User | null;
  accessToken: string | null;
  systemStatus: SystemStatus | null;
  initialized: boolean;
  requires2FASetup: boolean;
  sessionExpiresAt: string | null;
  idleTimeoutAt: string | null;
  sessionNotice: string | null;
  sudoExpiresAt: string | null;
  setAuth: (auth: AuthResponse) => void;
  setUser: (user: User | null) => void;
  setAccessToken: (token: string | null) => void;
  setSystemStatus: (status: SystemStatus) => void;
  setInitialized: (initialized: boolean) => void;
  setRequires2FASetup: (required: boolean) => void;
  setSessionNotice: (notice: string | null) => void;
  setSudoExpiresAt: (expiresAt: string | null) => void;
  clearAuth: (notice?: string) => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  accessToken: null,
  systemStatus: null,
  initialized: false,
  requires2FASetup: false,
  sessionExpiresAt: null,
  idleTimeoutAt: null,
  sessionNotice: null,
  sudoExpiresAt: null,
  setAuth: (auth) =>
    set({
      user: auth.user,
      accessToken: auth.access_token,
      initialized: true,
      requires2FASetup: Boolean(auth.requires_2fa_setup && !auth.user?.totp_enabled),
      sessionExpiresAt: auth.session_expires_at ?? null,
      idleTimeoutAt: auth.idle_timeout_at ?? null,
      sessionNotice: null,
    }),
  setUser: (user) =>
    set((state) => ({
      user,
      requires2FASetup: user?.totp_enabled ? false : state.requires2FASetup,
    })),
  setAccessToken: (accessToken) => set({ accessToken }),
  setSystemStatus: (systemStatus) => set({ systemStatus }),
  setInitialized: (initialized) => set({ initialized }),
  setRequires2FASetup: (requires2FASetup) => set({ requires2FASetup }),
  setSessionNotice: (sessionNotice) => set({ sessionNotice }),
  setSudoExpiresAt: (sudoExpiresAt) => set({ sudoExpiresAt }),
  clearAuth: (notice) =>
    set((state) => ({
      user: null,
      accessToken: null,
      initialized: true,
      requires2FASetup: false,
      sessionExpiresAt: null,
      idleTimeoutAt: null,
      sudoExpiresAt: null,
      sessionNotice: notice !== undefined ? notice : state.sessionNotice,
    })),
}));
