import { create } from 'zustand';
import {
  clearTokens as clearPlatformTokens,
  isNativeApp,
  setAccessToken as setPlatformAccessToken,
  setRefreshToken as setPlatformRefreshToken,
} from '@/lib/platform';
import { saveStoredMfaTrustToken } from '@/mobile/biometricLogin';
import { clearStreamTicketCache } from '@/lib/authenticatedMedia';
import type {
  AuthResponse,
  Mandatory2FASetupResponse,
  SystemStatus,
  User,
  UserSummary,
} from '@/types/api';

export const SESSION_EXPIRED_MESSAGE =
  'Tu sesión diaria ha caducado o ha sido revocada por seguridad. Inicia sesión de nuevo.';

interface AuthState {
  user: User | null;
  accessToken: string | null;
  systemStatus: SystemStatus | null;
  initialized: boolean;
  requires2FASetup: boolean;
  mfaSetupToken: string | null;
  mfaSetupUser: UserSummary | null;
  mfaSetupExpiresAt: number | null;
  sessionExpiresAt: string | null;
  idleTimeoutAt: string | null;
  sessionNotice: string | null;
  sudoExpiresAt: string | null;
  setAuth: (auth: AuthResponse) => void;
  setMfaSetup: (setup: Mandatory2FASetupResponse) => void;
  clearMfaSetup: () => void;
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
  mfaSetupToken: null,
  mfaSetupUser: null,
  mfaSetupExpiresAt: null,
  sessionExpiresAt: null,
  idleTimeoutAt: null,
  sessionNotice: null,
  sudoExpiresAt: null,
  setAuth: (auth) => {
    void setPlatformAccessToken(auth.access_token);
    if (auth.refresh_token) {
      void setPlatformRefreshToken(auth.refresh_token);
    }
    if (isNativeApp() && auth.mfa_trust_token) {
      const expiresAt =
        auth.mfa_trust_expires_at ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      void saveStoredMfaTrustToken(
        auth.mfa_trust_token,
        expiresAt,
        undefined,
        auth.user?.email
      );
    }
    set({
      user: auth.user,
      accessToken: auth.access_token,
      initialized: true,
      requires2FASetup: Boolean(auth.requires_2fa_setup && !auth.user?.totp_enabled),
      mfaSetupToken: null,
      mfaSetupUser: null,
      mfaSetupExpiresAt: null,
      sessionExpiresAt: auth.session_expires_at ?? null,
      idleTimeoutAt: auth.idle_timeout_at ?? null,
      sessionNotice: null,
      sudoExpiresAt: null,
    });
  },
  setMfaSetup: (setup) =>
    set({
      user: null,
      accessToken: null,
      initialized: true,
      requires2FASetup: true,
      mfaSetupToken: setup.setup_token,
      mfaSetupUser: setup.user ?? null,
      mfaSetupExpiresAt: Date.now() + (setup.expires_in > 0 ? setup.expires_in : 600) * 1000,
      sessionNotice: null,
      sudoExpiresAt: null,
    }),
  clearMfaSetup: () =>
    set({
      mfaSetupToken: null,
      mfaSetupUser: null,
      mfaSetupExpiresAt: null,
      requires2FASetup: false,
    }),
  setUser: (user) =>
    set((state) => ({
      user,
      requires2FASetup: user?.totp_enabled ? false : state.requires2FASetup,
    })),
  setAccessToken: (accessToken) => {
    void setPlatformAccessToken(accessToken);
    set({ accessToken });
  },
  setSystemStatus: (systemStatus) => set({ systemStatus }),
  setInitialized: (initialized) => set({ initialized }),
  setRequires2FASetup: (requires2FASetup) => set({ requires2FASetup }),
  setSessionNotice: (sessionNotice) => set({ sessionNotice }),
  setSudoExpiresAt: (sudoExpiresAt) => set({ sudoExpiresAt }),
  clearAuth: (notice) => {
    void clearPlatformTokens();
    clearStreamTicketCache();
    set((state) => ({
      user: null,
      accessToken: null,
      initialized: true,
      requires2FASetup: false,
      mfaSetupToken: null,
      mfaSetupUser: null,
      mfaSetupExpiresAt: null,
      sessionExpiresAt: null,
      idleTimeoutAt: null,
      sudoExpiresAt: null,
      sessionNotice: notice !== undefined ? notice : state.sessionNotice,
    }));
  },
}));
