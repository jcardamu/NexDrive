import React from 'react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { isNativeApp, openSystemBrowser } from '@/lib/platform';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { OAuthProvider } from '@/types/api';

const MOBILE_OAUTH_REDIRECT_URI = 'nexdrive://auth/oauth-callback';

export const GoogleLogo: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#4285F4"
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
    />
    <path
      fill="#34A853"
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
    />
    <path
      fill="#FBBC05"
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
    />
    <path
      fill="#EA4335"
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
    />
  </svg>
);

export const GitHubLogo: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z" />
  </svg>
);

export async function startOAuthRedirect(
  provider: OAuthProvider,
  mode: 'login' | 'link' = 'login'
): Promise<void> {
  const native = isNativeApp();
  if (mode === 'link') {
    try {
      const { auth_url } = await api.postOAuthLinkStart(provider, {
        client_type: native ? 'mobile' : 'web',
        redirect_uri: native ? MOBILE_OAUTH_REDIRECT_URI : undefined,
      });
      if (native) {
        await openSystemBrowser(auth_url);
      } else {
        window.location.assign(auth_url);
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : `No se pudo iniciar la vinculación con ${provider}.`
      );
    }
    return;
  }

  const url = api.getOAuthStartUrl(provider, {
    clientType: native ? 'mobile' : 'web',
    mode,
    redirectUri: native ? MOBILE_OAUTH_REDIRECT_URI : undefined,
  });
  if (native) {
    void openSystemBrowser(url);
  } else {
    window.location.assign(url);
  }
}

interface OAuthButtonsProps {
  disabled?: boolean;
  showDivider?: boolean;
}

/**
 * Renders dynamic OAuth2 provider buttons ONLY for providers advertised by
 * `GET /api/v1/capabilities`. Uses `openSystemBrowser()` on native Capacitor builds.
 */
export const OAuthButtons: React.FC<OAuthButtonsProps> = ({
  disabled = false,
  showDivider = true,
}) => {
  const oauthProviders = useCapabilitiesStore((s) => s.oauthProviders);
  const supported = oauthProviders.filter((p): p is 'github' | 'google' => p === 'github' || p === 'google');

  if (supported.length === 0) {
    return null;
  }

  return (
    <div className="space-y-3">
      {showDivider && (
        <div className="relative flex items-center py-0.5">
          <div className="flex-grow border-t border-border" />
          <span className="shrink mx-3 text-xs font-medium text-muted-foreground lowercase">o</span>
          <div className="flex-grow border-t border-border" />
        </div>
      )}

      <div className="grid grid-cols-1 gap-2.5">
        {supported.includes('github') && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => startOAuthRedirect('github', 'login')}
            className="w-full inline-flex items-center justify-center gap-2.5 py-2.5 px-4 rounded-xl border bg-background hover:bg-accent text-foreground text-sm font-medium transition-colors disabled:opacity-50"
          >
            <GitHubLogo className="w-4 h-4" />
            <span>Continuar con GitHub</span>
          </button>
        )}

        {supported.includes('google') && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => startOAuthRedirect('google', 'login')}
            className="w-full inline-flex items-center justify-center gap-2.5 py-2.5 px-4 rounded-xl border bg-background hover:bg-accent text-foreground text-sm font-medium transition-colors disabled:opacity-50"
          >
            <GoogleLogo className="w-4 h-4" />
            <span>Continuar con Google</span>
          </button>
        )}
      </div>
    </div>
  );
};
