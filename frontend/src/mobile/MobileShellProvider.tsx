import React, { Suspense, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { getApiBaseUrl, isNativeApp, registerDeepLinkHandler } from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';
import { useThemeStore } from '@/stores/themeStore';
import { getStoredBiometricCredential } from './biometricLogin';
import { MobileBottomNav } from './MobileBottomNav';
import { mobileApi } from './mobileApi';
import { useMobileStore } from './mobileStore';
import {
  checkBiometricAvailability,
  closeSystemBrowser,
  getNativeAppInfo,
  initNativePlatform,
  subscribeAppStateChange,
  subscribeNetworkStatus,
  subscribeShareIntent,
  syncStatusBarTheme,
} from './nativeAdapter';
import { ServerOnboarding } from './ServerOnboarding';
import type { MobileNavTab } from './types';

const LazyAppLockScreen = React.lazy(() =>
  import('./AppLockScreen').then((m) => ({ default: m.AppLockScreen }))
);
const LazyDocumentScannerModal = React.lazy(() =>
  import('./DocumentScannerModal').then((m) => ({ default: m.DocumentScannerModal }))
);
const LazyOfflineFilesModal = React.lazy(() =>
  import('./OfflineFilesModal').then((m) => ({ default: m.OfflineFilesModal }))
);
const LazyPhotoBackupSettingsModal = React.lazy(() =>
  import('./PhotoBackupSettingsModal').then((m) => ({ default: m.PhotoBackupSettingsModal }))
);
const LazyQRScannerApproveModal = React.lazy(() =>
  import('./QRScannerApproveModal').then((m) => ({ default: m.QRScannerApproveModal }))
);
const LazyShareIntentHandler = React.lazy(() =>
  import('./ShareIntentHandler').then((m) => ({ default: m.ShareIntentHandler }))
);

export interface MobileShellProviderProps {
  children: React.ReactNode;
  /** Optional override for previewing mobile shell on narrow viewports during web QA */
  forceMobileShell?: boolean;
  /** Active destination space/folder for scanner & quick uploads */
  activeSpaceId?: string | null;
  activeFolderId?: string | null;
  /** Optional navigation callback integrated with React Router in App.tsx */
  onNavigateTab?: (tab: MobileNavTab) => void;
  /** Optional host callbacks for shared Drive creation actions */
  onHostAction?: (
    action: 'uploadMedia' | 'uploadFile' | 'newFolder' | 'newMarkdown' | 'newWord' | 'newExcel' | 'newPowerPoint'
  ) => void;
}

export const MobileShellProvider: React.FC<MobileShellProviderProps> = ({
  children,
  forceMobileShell = false,
  activeSpaceId = null,
  activeFolderId = null,
  onNavigateTab,
  onHostAction,
}) => {
  const user = useAuthStore((s) => s.user);
  const themeMode = useThemeStore((s) => s.mode);

  const ready = useMobileStore((s) => s.ready);
  const activeServer = useMobileStore((s) => s.activeServer);
  const activeTab = useMobileStore((s) => s.activeTab);
  const storeActiveSpaceId = useMobileStore((s) => s.activeSpaceId);
  const storeActiveFolderId = useMobileStore((s) => s.activeFolderId);
  const activeModal = useMobileStore((s) => s.activeModal);

  const resolvedSpaceId = activeSpaceId ?? storeActiveSpaceId;
  const resolvedFolderId = activeSpaceId ? activeFolderId : (activeFolderId ?? storeActiveFolderId);
  const fabSheetOpen = useMobileStore((s) => s.fabSheetOpen);
  const isLocked = useMobileStore((s) => s.isLocked);
  const pendingShareFiles = useMobileStore((s) => s.pendingShareFiles);
  const pendingQRChallengeId = useMobileStore((s) => s.pendingQRChallengeId);

  const hydrate = useMobileStore((s) => s.hydrate);
  const setActiveTab = useMobileStore((s) => s.setActiveTab);
  const openModal = useMobileStore((s) => s.openModal);
  const closeModal = useMobileStore((s) => s.closeModal);
  const setFabSheetOpen = useMobileStore((s) => s.setFabSheetOpen);
  const setNetwork = useMobileStore((s) => s.setNetwork);
  const setPendingShareFiles = useMobileStore((s) => s.setPendingShareFiles);
  const clearPendingShareFiles = useMobileStore((s) => s.clearPendingShareFiles);
  const setPendingQRChallengeId = useMobileStore((s) => s.setPendingQRChallengeId);
  const markBackgrounded = useMobileStore((s) => s.markBackgrounded);
  const handleResumeCheckLock = useMobileStore((s) => s.handleResumeCheckLock);

  const [nativeActive, setNativeActive] = useState(() => isNativeApp() || forceMobileShell);
  const [adapterReady, setAdapterReady] = useState(false);
  const biometricToastShownForRef = useRef<string | null>(null);
  const lastHandledOAuthKeyRef = useRef<string | null>(null);

  // Initialize native adapter + hydrate server list / lock config
  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const initialized = await initNativePlatform();
        if (!mounted) return;
        const shouldActivate = initialized || isNativeApp() || forceMobileShell;
        setNativeActive(shouldActivate);
        setAdapterReady(true);
        if (shouldActivate) {
          await hydrate();
        }
      } catch (err) {
        console.error('[NexDrive Mobile] Startup error:', err);
        if (mounted) {
          setAdapterReady(true);
          useMobileStore.setState({ ready: true });
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, [forceMobileShell, hydrate]);

  // Sync Capacitor StatusBar with NexDrive dark/light theme
  useEffect(() => {
    if (!nativeActive) return;
    const isDark =
      themeMode === 'dark' ||
      (themeMode === 'system' &&
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    void syncStatusBarTheme(isDark);
  }, [nativeActive, themeMode]);

  // Subscribe to deep links (`nexdrive://auth/oauth-callback`, `nexdrive-qr://login`)
  useEffect(() => {
    if (!nativeActive) return;
    return registerDeepLinkHandler((event) => {
      if (event.path.includes('oauth-callback')) {
        void closeSystemBrowser();
        const linked = event.params.linked;
        const code = event.params.exchange_code || event.params.oauth_code;
        const err = event.params.error;
        const dedupeKey = linked
          ? `linked:${linked}`
          : code
            ? `code:${code}`
            : err
              ? `err:${err}:${event.url}`
              : null;
        if (dedupeKey && lastHandledOAuthKeyRef.current === dedupeKey) {
          return;
        }
        if (dedupeKey) {
          lastHandledOAuthKeyRef.current = dedupeKey;
        }
        if (linked) {
          toast.success(`Cuenta de ${linked} vinculada correctamente`);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('nexdrive:oauth-linked', { detail: { provider: linked } })
            );
          }
          return;
        }
        if (code && typeof window !== 'undefined') {
          const detail = { exchange_code: code, error: err };
          (
            window as unknown as {
              __nexdrivePendingOAuthCallback?: { exchange_code?: string; error?: string };
            }
          ).__nexdrivePendingOAuthCallback = detail;
          window.dispatchEvent(new CustomEvent('nexdrive:oauth-callback', { detail }));
          return;
        }
        if (err) {
          if (useAuthStore.getState().user) {
            toast.error(`No se pudo vincular la cuenta externa (${err})`);
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('nexdrive:oauth-linked', { detail: { error: err } })
              );
            }
          } else if (typeof window !== 'undefined') {
            const detail = { error: err };
            (
              window as unknown as {
                __nexdrivePendingOAuthCallback?: { exchange_code?: string; error?: string };
              }
            ).__nexdrivePendingOAuthCallback = detail;
            window.dispatchEvent(new CustomEvent('nexdrive:oauth-callback', { detail }));
          }
        }
      } else if (event.url.startsWith('nexdrive-qr://')) {
        const challengeId = event.params.c || event.params.challenge_id;
        if (challengeId) {
          setPendingQRChallengeId(challengeId);
        }
      }
    });
  }, [nativeActive, adapterReady, setPendingQRChallengeId]);

  // Subscribe to app foreground/background for configurable PIN/biometric lock
  useEffect(() => {
    if (!nativeActive) return;
    return subscribeAppStateChange((isActive) => {
      if (!isActive) {
        markBackgrounded();
      } else {
        handleResumeCheckLock();
      }
    });
  }, [nativeActive, markBackgrounded, handleResumeCheckLock]);

  // Subscribe to network changes & auto-sync offline pinned files on reconnect
  useEffect(() => {
    if (!nativeActive) return;
    return subscribeNetworkStatus((status) => {
      setNetwork(status);
      if (status.connected && user) {
        void import('./OfflineFilesManager')
          .then(({ OfflineFilesManager }) => OfflineFilesManager.syncPending())
          .catch(() => {});
      }
    });
  }, [nativeActive, setNetwork, user]);

  // Listen for server switcher trigger dispatched from LoginPage on native
  useEffect(() => {
    if (!nativeActive || typeof window === 'undefined') return;
    const onOpenSwitcher = () => openModal('serverSwitcher');
    window.addEventListener('nexdrive:open-server-switcher', onOpenSwitcher);
    return () => {
      window.removeEventListener('nexdrive:open-server-switcher', onOpenSwitcher);
    };
  }, [nativeActive, openModal]);

  // Subscribe to Android ACTION_SEND / ACTION_SEND_MULTIPLE share intents
  useEffect(() => {
    if (!nativeActive) return;
    return subscribeShareIntent((files) => {
      setPendingShareFiles(files);
    });
  }, [nativeActive, setPendingShareFiles]);

  // Register device token metadata with backend when authenticated on native
  useEffect(() => {
    if (!nativeActive || !isNativeApp() || !user) return;
    const plat = navigator.userAgent.toLowerCase().includes('android') ? 'android' : 'ios';
    void getNativeAppInfo().then((info) => {
      void mobileApi
        .registerMobileDevice({
          platform: plat,
          device_name: info.name,
          app_version: info.version,
        })
        .catch(() => {});
    });
  }, [nativeActive, user]);

  // Offer one-time discreet prompt to enroll fingerprint login after native login
  useEffect(() => {
    if (!nativeActive || !isNativeApp() || !user) {
      biometricToastShownForRef.current = null;
      return;
    }
    const serverOrigin = activeServer?.url || getApiBaseUrl().replace(/\/api\/v1$/i, '');
    const promptKey = `nexdrive_bio_enroll_prompt_dismissed_v1:${serverOrigin.toLowerCase()}:${user.email.toLowerCase()}`;
    if (biometricToastShownForRef.current === promptKey) return;

    let cancelled = false;
    const checkDismissed = () => {
      try {
        return typeof window !== 'undefined' && window.localStorage?.getItem(promptKey) === '1';
      } catch {
        return false;
      }
    };
    const markDismissed = () => {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(promptKey, '1');
        }
      } catch {
        // ignore storage errors
      }
    };

    if (checkDismissed()) return;

    void (async () => {
      const [available, existing] = await Promise.all([
        checkBiometricAvailability(),
        getStoredBiometricCredential(serverOrigin || undefined),
      ]);
      if (cancelled || !available || existing || checkDismissed()) return;

      biometricToastShownForRef.current = promptKey;
      toast('Acceso rápido con huella disponible', {
        description: 'Activa tu huella dactilar para iniciar sesión más rápido en este dispositivo.',
        duration: 9000,
        action: {
          label: 'Activar huella',
          onClick: () => {
            markDismissed();
            if (onNavigateTab) {
              setActiveTab('account');
              onNavigateTab('account');
            } else if (typeof window !== 'undefined') {
              window.history.pushState({}, '', '/settings/security');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }
          },
        },
        onDismiss: markDismissed,
        onAutoClose: markDismissed,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [nativeActive, user, activeServer?.url, onNavigateTab, setActiveTab]);

  // Desktop web pass-through (zero DOM overhead)
  if (!nativeActive) {
    return <>{children}</>;
  }

  // Wait for native server preferences hydration before mounting routes
  if (!ready) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-background text-foreground">
        <div className="w-8 h-8 rounded-full border-2 border-primary border-t-transparent animate-spin" />
      </div>
    );
  }

  // Require self-hosted server URL onboarding before login on native
  if (!activeServer && isNativeApp()) {
    return <ServerOnboarding mode="onboarding" />;
  }

  const handleSelectTab = (tab: MobileNavTab) => {
    setActiveTab(tab);
    if (onNavigateTab) {
      onNavigateTab(tab);
      return;
    }
    if (typeof window !== 'undefined') {
      const routeMap: Record<MobileNavTab, string> = {
        drive: '/drive',
        spaces: '/spaces',
        shared: '/drive?view=shared',
        jobs: '/drive?jobs=1',
        account: '/settings/security',
      };
      window.history.pushState({}, '', routeMap[tab]);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const handleAction = (
    action:
      | 'uploadMedia'
      | 'uploadFile'
      | 'scanDocument'
      | 'newFolder'
      | 'newMarkdown'
      | 'newWord'
      | 'newExcel'
      | 'newPowerPoint'
      | 'qrScanner'
      | 'offlineFiles'
      | 'photoBackup'
      | 'serverSwitcher'
  ) => {
    switch (action) {
      case 'scanDocument':
        openModal('docScanner');
        break;
      case 'qrScanner':
        openModal('qrScanner');
        break;
      case 'offlineFiles':
        openModal('offlineFiles');
        break;
      case 'photoBackup':
        openModal('photoBackup');
        break;
      case 'serverSwitcher':
        openModal('serverSwitcher');
        break;
      default:
        if (onHostAction) {
          onHostAction(action);
        } else if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('nexdrive:mobile-action', { detail: { action } })
          );
        }
        break;
    }
  };

  return (
    <div
      className="min-h-screen bg-background text-foreground"
      style={{
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: user ? 'calc(4.25rem + env(safe-area-inset-bottom))' : 'env(safe-area-inset-bottom)',
        paddingLeft: 'env(safe-area-inset-left)',
        paddingRight: 'env(safe-area-inset-right)',
      }}
    >
      <div key={activeServer?.id ?? 'none'}>{children}</div>

      {user && (
        <MobileBottomNav
          activeTab={activeTab}
          fabOpen={fabSheetOpen}
          onSelectTab={handleSelectTab}
          onToggleFab={setFabSheetOpen}
          onAction={handleAction}
        />
      )}

      {/* App Lock Overlay */}
      {isLocked && (
        <Suspense fallback={null}>
          <LazyAppLockScreen />
        </Suspense>
      )}

      {/* Modals (lazy-loaded only when opened so startup never loads pdfjs/pdf-lib) */}
      {activeModal === 'serverSwitcher' && (
        <ServerOnboarding mode="switcher" onClose={closeModal} />
      )}

      {activeModal === 'qrScanner' && (
        <Suspense fallback={null}>
          <LazyQRScannerApproveModal
            open
            initialChallengeId={pendingQRChallengeId}
            onClose={() => {
              setPendingQRChallengeId(null);
              closeModal();
            }}
          />
        </Suspense>
      )}

      {activeModal === 'docScanner' && (
        <Suspense fallback={null}>
          <LazyDocumentScannerModal
            open
            spaceId={resolvedSpaceId}
            parentId={resolvedFolderId}
            onClose={closeModal}
          />
        </Suspense>
      )}

      {activeModal === 'offlineFiles' && (
        <Suspense fallback={null}>
          <LazyOfflineFilesModal open onClose={closeModal} />
        </Suspense>
      )}

      {activeModal === 'photoBackup' && (
        <Suspense fallback={null}>
          <LazyPhotoBackupSettingsModal open onClose={closeModal} />
        </Suspense>
      )}

      {activeModal === 'shareIntent' && pendingShareFiles.length > 0 && (
        <Suspense fallback={null}>
          <LazyShareIntentHandler
            open
            files={pendingShareFiles}
            initialSpaceId={resolvedSpaceId}
            initialParentId={resolvedFolderId}
            onClose={() => {
              clearPendingShareFiles();
              closeModal();
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
