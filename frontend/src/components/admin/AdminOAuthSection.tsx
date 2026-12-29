import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { GitHubLogo, GoogleLogo } from '@/components/auth/OAuthButtons';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { AdminOAuthProviderConfig, AdminOAuthSettings } from '@/types/api';

interface ProviderFormState {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  clearSecret: boolean;
}

const emptyProviderState: ProviderFormState = {
  enabled: false,
  clientId: '',
  clientSecret: '',
  clearSecret: false,
};

function toFormState(cfg?: AdminOAuthProviderConfig): ProviderFormState {
  if (!cfg) return { ...emptyProviderState };
  return {
    enabled: cfg.enabled,
    clientId: cfg.client_id ?? '',
    clientSecret: '',
    clearSecret: false,
  };
}

function sourceBadge(cfg?: AdminOAuthProviderConfig) {
  if (!cfg) {
    return { label: 'Sin configurar', cls: 'bg-muted text-muted-foreground' };
  }
  if (cfg.enabled && cfg.configured) {
    return {
      label: cfg.source === 'db' ? 'Activo (BD)' : 'Activo (.env)',
      cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
    };
  }
  if (cfg.source === 'db' && !cfg.enabled) {
    return { label: 'Desactivado', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' };
  }
  return { label: 'Sin configurar', cls: 'bg-muted text-muted-foreground' };
}

export const AdminOAuthSection: React.FC = () => {
  const queryClient = useQueryClient();
  const fetchCapabilities = useCapabilitiesStore((s) => s.fetchCapabilities);

  const oauthQuery = useQuery({
    queryKey: ['admin', 'oauth'],
    queryFn: () => api.getAdminOAuthSettings(),
  });

  const [google, setGoogle] = useState<ProviderFormState>(emptyProviderState);
  const [github, setGithub] = useState<ProviderFormState>(emptyProviderState);
  const [linkByVerifiedEmail, setLinkByVerifiedEmail] = useState(true);
  const [autoRegister, setAutoRegister] = useState(false);
  const [allowedEmails, setAllowedEmails] = useState('');
  const [allowedDomains, setAllowedDomains] = useState('');
  const [saving, setSaving] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(() => {
    const data: AdminOAuthSettings | undefined = oauthQuery.data;
    if (!data) return;
    setGoogle(toFormState(data.google));
    setGithub(toFormState(data.github));
    setLinkByVerifiedEmail(data.link_by_verified_email);
    setAutoRegister(data.auto_register);
    setAllowedEmails((data.allowed_emails ?? []).join(', '));
    setAllowedDomains((data.allowed_domains ?? []).join(', '));
  }, [oauthQuery.data]);

  const copyCallback = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      toast.success('URL de callback copiada');
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      toast.error('No se pudo copiar automáticamente. Cópiala manualmente.');
    }
  };

  const splitCSV = (raw: string) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await api.updateAdminOAuthSettings({
        google: {
          enabled: google.enabled,
          client_id: google.clientId.trim(),
          ...(google.clientSecret.trim() ? { client_secret: google.clientSecret.trim() } : {}),
          clear_client_secret: google.clearSecret,
        },
        github: {
          enabled: github.enabled,
          client_id: github.clientId.trim(),
          ...(github.clientSecret.trim() ? { client_secret: github.clientSecret.trim() } : {}),
          clear_client_secret: github.clearSecret,
        },
        link_by_verified_email: linkByVerifiedEmail,
        auto_register: autoRegister,
        allowed_emails: splitCSV(allowedEmails),
        allowed_domains: splitCSV(allowedDomains),
      });
      queryClient.setQueryData(['admin', 'oauth'], updated);
      setGoogle(toFormState(updated.google));
      setGithub(toFormState(updated.github));
      await fetchCapabilities();
      toast.success('Configuración de Google y GitHub guardada y activada al instante');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al guardar configuración OAuth2');
    } finally {
      setSaving(false);
    }
  };

  const googleData = oauthQuery.data?.google;
  const githubData = oauthQuery.data?.github;
  const googleBadge = sourceBadge(googleData);
  const githubBadge = sourceBadge(githubData);

  return (
    <section className="rounded-2xl border bg-card p-5 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="font-semibold text-base flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-primary" />
            Inicio de sesión con Google y GitHub (OAuth2)
          </h2>
          <p className="text-xs text-muted-foreground">
            Configura las credenciales directamente aquí sin reiniciar contenedores. Los secretos se
            cifran con AES-256-GCM en PostgreSQL y nunca vuelven a exponerse en texto plano.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setGuideOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent"
        >
          ¿Dónde consigo las claves?
          {guideOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>

      {guideOpen && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-4 rounded-xl border bg-muted/30 text-xs leading-relaxed">
          <div className="space-y-1">
            <p className="font-semibold flex items-center gap-1.5">
              <GoogleLogo className="w-3.5 h-3.5" /> Google Cloud Console (gratis)
            </p>
            <ol className="list-decimal list-inside space-y-0.5 text-muted-foreground">
              <li>Abre APIs y servicios → Credenciales.</li>
              <li>Pulsa Crear credenciales → ID de cliente de OAuth → Aplicación web.</li>
              <li>Pega la URL de callback de Google en «URIs de redireccionamiento autorizados».</li>
              <li>Copia el Client ID y Client Secret aquí y pulsa Guardar.</li>
            </ol>
          </div>
          <div className="space-y-1">
            <p className="font-semibold flex items-center gap-1.5">
              <GitHubLogo className="w-3.5 h-3.5" /> GitHub OAuth Apps (gratis)
            </p>
            <ol className="list-decimal list-inside space-y-0.5 text-muted-foreground">
              <li>Abre Settings → Developer settings → OAuth Apps → New OAuth App.</li>
              <li>Homepage URL: <span className="font-mono">{oauthQuery.data?.public_url || 'https://tu-dominio'}</span></li>
              <li>Pega la URL de callback de GitHub en «Authorization callback URL».</li>
              <li>Genera un Client Secret, pega ambos datos aquí y pulsa Guardar.</li>
            </ol>
          </div>
        </div>
      )}

      {oauthQuery.isLoading ? (
        <div className="py-6 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" /> Cargando configuración OAuth2...
        </div>
      ) : (
        <form onSubmit={handleSave} className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Google Card */}
            <div className="rounded-xl border bg-background/60 p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <GoogleLogo className="w-4 h-4" />
                  <span className="text-sm font-semibold">Google</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${googleBadge.cls}`}>
                    {googleBadge.label}
                  </span>
                </div>
                <div className="inline-flex items-center gap-2 select-none">
                  <span className="text-muted-foreground">Habilitar</span>
                  <ToggleSwitch
                    size="sm"
                    checked={google.enabled}
                    onCheckedChange={(checked) => setGoogle((s) => ({ ...s, enabled: checked }))}
                    aria-label="Habilitar Google OAuth2"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-muted-foreground mb-1">
                  Callback URL autorizada (copiar en Google Cloud)
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    readOnly
                    value={googleData?.callback_url ?? ''}
                    className="flex-1 min-w-0 rounded-lg border bg-muted/40 px-2.5 py-1.5 font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={() => googleData?.callback_url && void copyCallback('google', googleData.callback_url)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border bg-background hover:bg-accent shrink-0"
                  >
                    {copiedKey === 'google' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    Copiar
                  </button>
                </div>
              </div>

              <div>
                <label className="block font-medium text-muted-foreground mb-1">Client ID</label>
                <input
                  type="text"
                  value={google.clientId}
                  onChange={(e) => setGoogle((s) => ({ ...s, clientId: e.target.value }))}
                  placeholder="xxxxx.apps.googleusercontent.com"
                  className="w-full rounded-lg border bg-background px-3 py-2 text-xs font-mono"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-medium text-muted-foreground">Client Secret</label>
                  {googleData?.has_client_secret && googleData.source === 'db' && !google.clearSecret && (
                    <button
                      type="button"
                      onClick={() => setGoogle((s) => ({ ...s, clearSecret: true, clientSecret: '' }))}
                      className="inline-flex items-center gap-1 text-[11px] text-destructive hover:underline"
                    >
                      <Trash2 className="w-3 h-3" /> Borrar secreto
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={google.clientSecret}
                  onChange={(e) =>
                    setGoogle((s) => ({ ...s, clientSecret: e.target.value, clearSecret: false }))
                  }
                  placeholder={
                    google.clearSecret
                      ? 'Se borrará al guardar — escribe uno nuevo para sustituirlo'
                      : googleData?.has_client_secret
                        ? '•••••••• (secreto guardado — déjalo vacío para mantenerlo)'
                        : 'GOCSPX-...'
                  }
                  className="w-full rounded-lg border bg-background px-3 py-2 text-xs font-mono"
                />
              </div>
            </div>

            {/* GitHub Card */}
            <div className="rounded-xl border bg-background/60 p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <GitHubLogo className="w-4 h-4" />
                  <span className="text-sm font-semibold">GitHub</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${githubBadge.cls}`}>
                    {githubBadge.label}
                  </span>
                </div>
                <div className="inline-flex items-center gap-2 select-none">
                  <span className="text-muted-foreground">Habilitar</span>
                  <ToggleSwitch
                    size="sm"
                    checked={github.enabled}
                    onCheckedChange={(checked) => setGithub((s) => ({ ...s, enabled: checked }))}
                    aria-label="Habilitar GitHub OAuth2"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-muted-foreground mb-1">
                  Callback URL autorizada (copiar en GitHub OAuth App)
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    readOnly
                    value={githubData?.callback_url ?? ''}
                    className="flex-1 min-w-0 rounded-lg border bg-muted/40 px-2.5 py-1.5 font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={() => githubData?.callback_url && void copyCallback('github', githubData.callback_url)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border bg-background hover:bg-accent shrink-0"
                  >
                    {copiedKey === 'github' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    Copiar
                  </button>
                </div>
              </div>

              <div>
                <label className="block font-medium text-muted-foreground mb-1">Client ID</label>
                <input
                  type="text"
                  value={github.clientId}
                  onChange={(e) => setGithub((s) => ({ ...s, clientId: e.target.value }))}
                  placeholder="Ov23li..."
                  className="w-full rounded-lg border bg-background px-3 py-2 text-xs font-mono"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-medium text-muted-foreground">Client Secret</label>
                  {githubData?.has_client_secret && githubData.source === 'db' && !github.clearSecret && (
                    <button
                      type="button"
                      onClick={() => setGithub((s) => ({ ...s, clearSecret: true, clientSecret: '' }))}
                      className="inline-flex items-center gap-1 text-[11px] text-destructive hover:underline"
                    >
                      <Trash2 className="w-3 h-3" /> Borrar secreto
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={github.clientSecret}
                  onChange={(e) =>
                    setGithub((s) => ({ ...s, clientSecret: e.target.value, clearSecret: false }))
                  }
                  placeholder={
                    github.clearSecret
                      ? 'Se borrará al guardar — escribe uno nuevo para sustituirlo'
                      : githubData?.has_client_secret
                        ? '•••••••• (secreto guardado — déjalo vacío para mantenerlo)'
                        : 'Client Secret de GitHub'
                  }
                  className="w-full rounded-lg border bg-background px-3 py-2 text-xs font-mono"
                />
              </div>
            </div>
          </div>

          {/* Access Policy */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div className="flex items-start justify-between gap-3 p-3 rounded-xl border bg-muted/20">
              <div>
                <p className="font-medium text-sm">Vincular por correo verificado</p>
                <p className="text-muted-foreground">
                  Si el email de Google/GitHub coincide con una cuenta existente, se enlaza
                  automáticamente (recomendado para servidor privado).
                </p>
              </div>
              <ToggleSwitch
                size="sm"
                checked={linkByVerifiedEmail}
                onCheckedChange={setLinkByVerifiedEmail}
                aria-label="Vincular por correo verificado"
                className="mt-0.5"
              />
            </div>

            <div className="flex items-start justify-between gap-3 p-3 rounded-xl border bg-muted/20">
              <div>
                <p className="font-medium text-sm">Auto-registro de nuevos usuarios</p>
                <p className="text-muted-foreground">
                  Déjalo desactivado para mantener el servidor privado (solo cuentas creadas o en la
                  lista permitida).
                </p>
              </div>
              <ToggleSwitch
                size="sm"
                checked={autoRegister}
                onCheckedChange={setAutoRegister}
                aria-label="Auto-registro de nuevos usuarios"
                className="mt-0.5"
              />
            </div>

            <div>
              <label className="block font-medium text-muted-foreground mb-1">
                Correos permitidos (opcional, separados por coma)
              </label>
              <input
                type="text"
                value={allowedEmails}
                onChange={(e) => setAllowedEmails(e.target.value)}
                placeholder="tu@gmail.com, familiar@gmail.com"
                className="w-full rounded-xl border bg-background px-3 py-2 text-xs"
              />
            </div>

            <div>
              <label className="block font-medium text-muted-foreground mb-1">
                Dominios permitidos (opcional, separados por coma)
              </label>
              <input
                type="text"
                value={allowedDomains}
                onChange={(e) => setAllowedDomains(e.target.value)}
                placeholder="midominio.com"
                className="w-full rounded-xl border bg-background px-3 py-2 text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-primary shrink-0" />
              Al guardar se solicitará Modo Sudo. El 2FA obligatorio con Google Authenticator sigue
              aplicando siempre.
            </p>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {saving && <Loader2 className="w-4 h-4 animate-spin" />}
              Guardar configuración OAuth2
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
