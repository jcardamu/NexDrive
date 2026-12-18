import React, { useEffect } from 'react';
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
} from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { Loader2 } from 'lucide-react';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';
import { applyThemeToDom, useThemeStore } from '@/stores/themeStore';
import '@/plugins'; // Register built-in FilePlugins
import { SetupPage } from '@/pages/SetupPage';
import { LoginPage } from '@/pages/LoginPage';
import { RegisterPage } from '@/pages/RegisterPage';
import { DrivePage } from '@/pages/DrivePage';
import { SpacesPage } from '@/pages/SpacesPage';
import { AdminPage } from '@/pages/AdminPage';
import { PublicSharePage } from '@/pages/PublicSharePage';
import { SecuritySettingsPage } from '@/pages/SecuritySettingsPage';
import { GlobalSudoHost } from '@/components/security/SudoModal';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

const BootstrapGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { initialized, setSystemStatus, setAuth, clearAuth } = useAuthStore();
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
        const status = await api.getSystemStatus();
        if (cancelled) return;
        setSystemStatus(status);
        if (status.needs_setup) {
          clearAuth();
          return;
        }
        try {
          const auth = await api.postRefresh();
          if (!cancelled) setAuth(auth);
        } catch {
          try {
            const me = await api.getMe();
            if (!cancelled) {
              useAuthStore.getState().setUser(me);
              useAuthStore.getState().setInitialized(true);
            }
          } catch {
            if (!cancelled) clearAuth();
          }
        }
      } catch {
        if (!cancelled) clearAuth();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setSystemStatus, setAuth, clearAuth]);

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
  const { user, systemStatus } = useAuthStore();
  if (systemStatus?.needs_setup) {
    return <Navigate to="/setup" replace />;
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
};

const PublicAuthOnly: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, systemStatus } = useAuthStore();
  if (systemStatus?.needs_setup) {
    return <Navigate to="/setup" replace />;
  }
  if (user) {
    return <Navigate to="/drive" replace />;
  }
  return <>{children}</>;
};

const SetupGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, systemStatus } = useAuthStore();
  if (systemStatus && !systemStatus.needs_setup) {
    return <Navigate to={user ? '/drive' : '/login'} replace />;
  }
  return <>{children}</>;
};

export const App: React.FC = () => {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <BootstrapGate>
          <Routes>
            <Route path="/s/:token" element={<PublicSharePage />} />
            <Route
              path="/setup"
              element={
                <SetupGate>
                  <SetupPage />
                </SetupGate>
              }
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
            <Route path="*" element={<Navigate to="/drive" replace />} />
          </Routes>
          <GlobalSudoHost />
        </BootstrapGate>
      </BrowserRouter>
      <Toaster richColors position="bottom-left" />
    </QueryClientProvider>
  );
};

export default App;
