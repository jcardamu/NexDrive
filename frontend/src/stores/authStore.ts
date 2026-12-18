import { create } from 'zustand';
import type { AuthResponse, SystemStatus, User } from '@/types/api';

interface AuthState {
  user: User | null;
  accessToken: string | null;
  systemStatus: SystemStatus | null;
  initialized: boolean;
  setAuth: (auth: AuthResponse) => void;
  setUser: (user: User | null) => void;
  setAccessToken: (token: string | null) => void;
  setSystemStatus: (status: SystemStatus) => void;
  setInitialized: (initialized: boolean) => void;
  clearAuth: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  accessToken: null,
  systemStatus: null,
  initialized: false,
  setAuth: (auth) =>
    set({
      user: auth.user,
      accessToken: auth.access_token,
      initialized: true,
    }),
  setUser: (user) => set({ user }),
  setAccessToken: (accessToken) => set({ accessToken }),
  setSystemStatus: (systemStatus) => set({ systemStatus }),
  setInitialized: (initialized) => set({ initialized }),
  clearAuth: () =>
    set({
      user: null,
      accessToken: null,
      initialized: true,
    }),
}));
