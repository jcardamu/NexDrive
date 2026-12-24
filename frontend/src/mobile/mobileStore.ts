import { create } from 'zustand';
import {
  getConfiguredServers,
  getSecureStorageItem,
  setSecureStorageItem,
  type ServerConfig,
} from '@/lib/platform';
import type {
  AppLockConfig,
  MobileModalKind,
  MobileNavTab,
  NetworkStatusSnapshot,
  SharedIntentFile,
} from './types';

const LOCK_CONFIG_KEY = 'app_lock_config_v1';

const DEFAULT_LOCK_CONFIG: AppLockConfig = {
  enabled: false,
  biometricEnabled: false,
  timeoutSeconds: 60,
  pinHash: null,
  pinSalt: null,
};

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomSaltHex(): string {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

interface MobileState {
  ready: boolean;
  servers: ServerConfig[];
  activeServer: ServerConfig | null;
  activeTab: MobileNavTab;
  activeSpaceId: string | null;
  activeFolderId: string | null;
  activeModal: MobileModalKind;
  fabSheetOpen: boolean;
  lockConfig: AppLockConfig;
  isLocked: boolean;
  lastBackgroundAt: number | null;
  network: NetworkStatusSnapshot;
  pendingShareFiles: SharedIntentFile[];
  pendingQRChallengeId: string | null;

  hydrate: () => Promise<void>;
  setServers: (servers: ServerConfig[]) => void;
  setActiveTab: (tab: MobileNavTab) => void;
  setActiveLocation: (spaceId: string | null, folderId: string | null) => void;
  openModal: (modal: MobileModalKind) => void;
  closeModal: () => void;
  setFabSheetOpen: (open: boolean) => void;
  setNetwork: (network: NetworkStatusSnapshot) => void;
  setPendingShareFiles: (files: SharedIntentFile[]) => void;
  clearPendingShareFiles: () => void;
  setPendingQRChallengeId: (id: string | null) => void;

  configureAppLockPin: (pin: string, biometricEnabled: boolean, timeoutSeconds: number) => Promise<void>;
  verifyAppLockPin: (pin: string) => Promise<boolean>;
  updateAppLockSettings: (patch: Partial<Pick<AppLockConfig, 'enabled' | 'biometricEnabled' | 'timeoutSeconds'>>) => Promise<void>;
  disableAppLock: () => Promise<void>;
  markBackgrounded: () => void;
  handleResumeCheckLock: () => void;
  unlockApp: () => void;
}

export const useMobileStore = create<MobileState>((set, get) => ({
  ready: false,
  servers: [],
  activeServer: null,
  activeTab: 'drive',
  activeSpaceId: null,
  activeFolderId: null,
  activeModal: null,
  fabSheetOpen: false,
  lockConfig: DEFAULT_LOCK_CONFIG,
  isLocked: false,
  lastBackgroundAt: null,
  network: { connected: true, connectionType: 'unknown' },
  pendingShareFiles: [],
  pendingQRChallengeId: null,

  hydrate: async () => {
    const servers = await getConfiguredServers();
    const activeServer = servers.find((s) => s.active) ?? servers[0] ?? null;

    let lockConfig = DEFAULT_LOCK_CONFIG;
    try {
      const raw = await getSecureStorageItem(LOCK_CONFIG_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AppLockConfig>;
        lockConfig = {
          enabled: Boolean(parsed.enabled && parsed.pinHash && parsed.pinSalt),
          biometricEnabled: Boolean(parsed.biometricEnabled),
          timeoutSeconds:
            typeof parsed.timeoutSeconds === 'number' && parsed.timeoutSeconds >= 0
              ? parsed.timeoutSeconds
              : 60,
          pinHash: typeof parsed.pinHash === 'string' ? parsed.pinHash : null,
          pinSalt: typeof parsed.pinSalt === 'string' ? parsed.pinSalt : null,
        };
      }
    } catch {
      lockConfig = DEFAULT_LOCK_CONFIG;
    }

    set({
      ready: true,
      servers,
      activeServer,
      lockConfig,
      isLocked: lockConfig.enabled,
    });
  },

  setServers: (servers) => {
    const activeServer = servers.find((s) => s.active) ?? servers[0] ?? null;
    set({ servers, activeServer });
  },

  setActiveTab: (activeTab) => set({ activeTab }),
  setActiveLocation: (activeSpaceId, activeFolderId) =>
    set({ activeSpaceId, activeFolderId }),
  openModal: (activeModal) => set({ activeModal, fabSheetOpen: false }),
  closeModal: () => set({ activeModal: null }),
  setFabSheetOpen: (fabSheetOpen) => set({ fabSheetOpen }),
  setNetwork: (network) => set({ network }),

  setPendingShareFiles: (files) =>
    set({
      pendingShareFiles: files,
      activeModal: files.length > 0 ? 'shareIntent' : get().activeModal,
    }),

  clearPendingShareFiles: () => set({ pendingShareFiles: [] }),

  setPendingQRChallengeId: (pendingQRChallengeId) =>
    set({
      pendingQRChallengeId,
      activeModal: pendingQRChallengeId ? 'qrScanner' : get().activeModal,
    }),

  configureAppLockPin: async (pin, biometricEnabled, timeoutSeconds) => {
    const salt = randomSaltHex();
    const hash = await sha256Hex(`${salt}:${pin}`);
    const nextConfig: AppLockConfig = {
      enabled: true,
      biometricEnabled,
      timeoutSeconds,
      pinHash: hash,
      pinSalt: salt,
    };
    await setSecureStorageItem(LOCK_CONFIG_KEY, JSON.stringify(nextConfig));
    set({ lockConfig: nextConfig, isLocked: false });
  },

  verifyAppLockPin: async (pin) => {
    const { lockConfig } = get();
    if (!lockConfig.pinHash || !lockConfig.pinSalt) return false;
    const candidate = await sha256Hex(`${lockConfig.pinSalt}:${pin}`);
    return candidate === lockConfig.pinHash;
  },

  updateAppLockSettings: async (patch) => {
    const nextConfig: AppLockConfig = { ...get().lockConfig, ...patch };
    await setSecureStorageItem(LOCK_CONFIG_KEY, JSON.stringify(nextConfig));
    set({ lockConfig: nextConfig });
  },

  disableAppLock: async () => {
    await setSecureStorageItem(LOCK_CONFIG_KEY, null);
    set({ lockConfig: DEFAULT_LOCK_CONFIG, isLocked: false });
  },

  markBackgrounded: () => set({ lastBackgroundAt: Date.now() }),

  handleResumeCheckLock: () => {
    const { lockConfig, lastBackgroundAt } = get();
    if (!lockConfig.enabled || !lastBackgroundAt) return;
    const elapsedSeconds = (Date.now() - lastBackgroundAt) / 1000;
    if (elapsedSeconds >= lockConfig.timeoutSeconds) {
      set({ isLocked: true });
    }
    set({ lastBackgroundAt: null });
  },

  unlockApp: () => set({ isLocked: false, lastBackgroundAt: null }),
}));
