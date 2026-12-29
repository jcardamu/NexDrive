import React, { Suspense, useEffect, useState } from 'react';
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useNavigate,
} from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { Toaster, toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { api, refreshAccessToken } from '@/api/client';
import { completeAccountSwitch } from '@/components/auth/accountSwitch';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { applyThemeToDom, useThemeStore } from '@/stores/themeStore';
import '@/plugins'; // Register built-in FilePlugins
import { GlobalSudoHost } from '@/components/security/SudoModal';
import { isNativeApp } from '@/lib/platform';
import type { MobileNavTab } from '@/mobile/types';

const LazyMobileShellProvider = React.lazy(() =>
  import('@/mobile/MobileShellProvider').then((m) => ({
    default: m.MobileShellProvider,
  }))
);

const SetupPage = React.lazy(() =>
  import('@/pages/SetupPage').then((m) => ({ default: m.SetupPage }))
);
const LoginPage = React.lazy(() =>
  import('@/pages/LoginPage').then((m) => ({ default: m.LoginPage }))
);
const RegisterPage = React.lazy(() =>
  import('@/pages/RegisterPage').then((m) => ({ default: m.RegisterPage }))
);
const Mandatory2FASetup = React.lazy(() =>
  import('@/components/auth/Mandatory2FASetup').then((m) => ({ default: m.Mandatory2FASetup }))
);
const DrivePage = React.lazy(() =>
  import('@/pages/DrivePage').then((m) => ({ default: m.DrivePage }))
);
const SpacesPage = React.lazy(() =>
  import('@/pages/SpacesPage').then((m) => ({ default: m.SpacesPage }))
);
const AdminPage = React.lazy(() =>
  import('@/pages/AdminPage').then((m) => ({ default: m.AdminPage }))
);
const PublicSharePage = React.lazy(() =>
  import('@/pages/PublicSharePage').then((m) => ({ default: m.PublicSharePage }))
);
const SecuritySettingsPage = React.lazy(() =>
  import('@/pages/SecuritySettingsPage').then((m) => ({ default: m.SecuritySettingsPage }))
);
const StorageAnalyzerPage = React.lazy(() =>
  import('@/pages/StorageAnalyzerPage').then((m) => ({ default: m.StorageAnalyzerPage }))
);
const VaultPage = React.lazy(() =>
  import('@/pages/VaultPage').then((m) => ({ default: m.VaultPage }))
);
const GlobalAudioPlayer = React.lazy(() =>
  import('@/components/media/GlobalAudioPlayer').then((m) => ({ default: m.GlobalAudioPlayer }))
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 45_000,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

const PageFallback: React.FC = () => (
  <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-background text-foreground">
    <Loader2 className="w-6 h-6 animate-spin text-primary" />
  </div>
);

const BootstrapGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { initialized, setSystemStatus, clearAuth } = useAuthStore();
  const fetchCapabilities = useCapabilitiesStore((s) => s.fetchCapabilities);
  const officeEnabled = useCapabilitiesStore((s) => s.officeEnabled);
  const officeStarting = useCapabilitiesStore((s) => s.officeStarting);
  const themeMode = useThemeStore((s) => s.mode);

  useEffect(() => {
    applyThemeToDom(themeMode);
    if (themeMode !== 'system' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyThemeToDom('system');
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, [themeMode]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Fetch public runtime capabilities in parallel (works for /s/:token too)
        const [status] = await Promise.all([
          api.getSystemStatus(),
          fetchCapabilities(),
        ]);
        if (cancelled) return;
        setSystemStatus(status);
        if (status.needs_setup) {
          clearAuth();
          return;
        }
        const token = await refreshAccessToken({ silentOnNoSession: true });
        if (!token && !cancelled) {
          clearAuth();
        }
      } catch {
        if (!cancelled) clearAuth();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setSystemStatus, clearAuth, fetchCapabilities]);

  // Poll capabilities every 5s while ONLYOFFICE container is warming up
  useEffect(() => {
    if (!officeEnabled || !officeStarting) return;
    const timer = window.setInterval(() => {
      void fetchCapabilities();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [officeEnabled, officeStarting, fetchCapabilities]);

  if (!initialized) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-background text-foreground">
        <Loader2 className="w-7 h-7 animate-spin text-primary" />
        <p className="text-xs text-muted-foreground">Conectando con NexDrive...</p>
      </div>
    );
  }

  return <>{children}</>;
};

const RequireAuth: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, mfaSetupToken, systemStatus } = useAuthStore();
  if (systemStatus?.needs_setup) {
    return <Navigate to="/setup" replace />;
  }
  if (mfaSetupToken && !user) {
    return <Navigate to="/setup-2fa" replace />;
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
};

const PublicAuthOnly: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, mfaSetupToken, systemStatus } = useAuthStore();
  if (systemStatus?.needs_setup) {
    return <Navigate to="/setup" replace />;
  }
  if (mfaSetupToken && !user) {
    return <Navigate to="/setup-2fa" replace />;
  }
  if (user) {
    return <Navigate to="/drive" replace />;
  }
  return <>{children}</>;
};

const Mandatory2FASetupRoute: React.FC = () => {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, mfaSetupToken } = useAuthStore();

  if (user) {
    return <Navigate to="/drive" replace />;
  }
  if (!mfaSetupToken) {
    return <Navigate to="/login" replace />;
  }

  return (
    <Mandatory2FASetup
      standalone
      onComplete={(auth) => {
        completeAccountSwitch(qc, auth);
        toast.success(`Hola, ${auth.user.name}`);
        navigate('/drive', { replace: true });
      }}
      onCancel={() => navigate('/login', { replace: true })}
    />
  );
};

const SetupGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, mfaSetupToken, systemStatus } = useAuthStore();
  if (mfaSetupToken && !user) {
    return <Navigate to="/setup-2fa" replace />;
  }
  if (systemStatus && !systemStatus.needs_setup) {
    return <Navigate to={user ? '/drive' : '/login'} replace />;
  }
  return <>{children}</>;
};

const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigate = useNavigate();
  if (!isNativeApp()) {
    return <>{children}</>;
  }
  const handleNavigateTab = (tab: MobileNavTab) => {
    switch (tab) {
      case 'drive':
        navigate('/drive');
        break;
      case 'spaces':
        navigate('/spaces');
        break;
      case 'shared':
        navigate('/shared');
        break;
      case 'jobs':
        navigate('/drive');
        window.dispatchEvent(new CustomEvent('nexdrive:open-jobs'));
        break;
      case 'account':
        navigate('/settings/security');
        break;
    }
  };
  return (
    <Suspense fallback={<PageFallback />}>
      <LazyMobileShellProvider onNavigateTab={handleNavigateTab}>
        {children}
      </LazyMobileShellProvider>
    </Suspense>
  );
};

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown): void {
    console.error('[NexDrive] Uncaught UI error:', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center p-6 bg-background text-foreground">
          <div className="w-full max-w-md rounded-2xl border bg-card p-6 space-y-4 shadow-lg">
            <h1 className="text-lg font-bold">Ha ocurrido un error al cargar NexDrive</h1>
            <p className="text-xs text-muted-foreground break-words">
              {this.state.message || 'Error inesperado de renderizado.'}
            </p>
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false, message: '' });
                window.location.reload();
              }}
              className="w-full min-h-[44px] rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
            >
              Reintentar
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const AuthenticatedGlobalAudio: React.FC = () => {
  const user = useAuthStore((s) => s.user);
  if (!user) return null;
  return (
    <Suspense fallback={null}>
      <GlobalAudioPlayer />
    </Suspense>
  );
};

export const App: React.FC = () => {
  const themeMode = useThemeStore((s) => s.mode);
  const [studioOpenCount, setStudioOpenCount] = useState(0);
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => {
    if (themeMode === 'dark') return 'dark';
    if (themeMode === 'light') return 'light';
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return 'light';
  });

  useEffect(() => {
    if (themeMode === 'dark' || themeMode === 'light') {
      setResolvedTheme(themeMode);
      return;
    }
    if (typeof window === 'undefined' || !window.matchMedia) {
      setResolvedTheme('light');
      return;
    }
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setResolvedTheme(mql.matches ? 'dark' : 'light');
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [themeMode]);

  useEffect(() => {
    const handleStudioOverlay = (ev: Event) => {
      const open = Boolean((ev as CustomEvent<{ open?: boolean }>).detail?.open);
      setStudioOpenCount((count) => (open ? count + 1 : Math.max(0, count - 1)));
    };
    window.addEventListener('nexdrive:studio-overlay', handleStudioOverlay);
    return () => window.removeEventListener('nexdrive:studio-overlay', handleStudioOverlay);
  }, []);

  return (
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AppShell>
            <BootstrapGate>
          <Suspense fallback={<PageFallback />}>
            <Routes>
            <Route path="/s/:token" element={<PublicSharePage />} />
            <Route path="/s/:token/*" element={<PublicSharePage />} />
            <Route
              path="/setup"
              element={
                <SetupGate>
                  <SetupPage />
                </SetupGate>
              }
            />
            <Route
              path="/setup-2fa"
              element={<Mandatory2FASetupRoute />}
            />
            <Route
              path="/login"
              element={
                <PublicAuthOnly>
                  <LoginPage />
                </PublicAuthOnly>
              }
            />
            <Route
              path="/login/oauth-callback"
              element={
                <PublicAuthOnly>
                  <LoginPage />
                </PublicAuthOnly>
              }
            />
            <Route
              path="/login/reset-password"
              element={
                <PublicAuthOnly>
                  <LoginPage />
                </PublicAuthOnly>
              }
            />
            <Route
              path="/register"
              element={
                <PublicAuthOnly>
                  <RegisterPage />
                </PublicAuthOnly>
              }
            />
            <Route
              path="/drive"
              element={
                <RequireAuth>
                  <DrivePage view="files" />
                </RequireAuth>
              }
            />
            <Route
              path="/drive/spaces/:spaceId"
              element={
                <RequireAuth>
                  <DrivePage view="files" />
                </RequireAuth>
              }
            />
            <Route
              path="/spaces"
              element={
                <RequireAuth>
                  <SpacesPage />
                </RequireAuth>
              }
            />
            <Route
              path="/shared"
              element={
                <RequireAuth>
                  <DrivePage view="shared_with_me" />
                </RequireAuth>
              }
            />
            <Route
              path="/recent"
              element={
                <RequireAuth>
                  <DrivePage view="recent" />
                </RequireAuth>
              }
            />
            <Route
              path="/starred"
              element={
                <RequireAuth>
                  <DrivePage view="starred" />
                </RequireAuth>
              }
            />
            <Route
              path="/trash"
              element={
                <RequireAuth>
                  <DrivePage view="trash" />
                </RequireAuth>
              }
            />
            <Route
              path="/admin"
              element={
                <RequireAuth>
                  <AdminPage />
                </RequireAuth>
              }
            />
            <Route
              path="/settings/security"
              element={
                <RequireAuth>
                  <SecuritySettingsPage />
                </RequireAuth>
              }
            />
            <Route
              path="/storage"
              element={
                <RequireAuth>
                  <StorageAnalyzerPage />
                </RequireAuth>
              }
            />
            <Route
              path="/vault"
              element={
                <RequireAuth>
                  <VaultPage />
                </RequireAuth>
              }
            />
            <Route path="*" element={<Navigate to="/drive" replace />} />
            </Routes>
          </Suspense>
          <AuthenticatedGlobalAudio />
          <GlobalSudoHost />
            </BootstrapGate>
          </AppShell>
        </BrowserRouter>
        <Toaster
          theme={resolvedTheme}
          richColors
          position={studioOpenCount > 0 ? 'bottom-left' : 'bottom-right'}
        />
      </QueryClientProvider>
    </AppErrorBoundary>
  );
};

export default App;
