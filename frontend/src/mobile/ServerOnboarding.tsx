import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Globe,
  Loader2,
  Plus,
  Server,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  addOrUpdateServer,
  makeServerIdFromUrl,
  probeServerCapabilities,
  removeServer,
  setActiveServer,
  type CapabilitiesProbeResult,
  type ServerConfig,
} from '@/lib/platform';
import { useMobileStore } from './mobileStore';

interface ServerOnboardingProps {
  mode?: 'onboarding' | 'switcher';
  onClose?: () => void;
  onServerActivated?: (server: ServerConfig) => void;
}

export const ServerOnboarding: React.FC<ServerOnboardingProps> = ({
  mode = 'onboarding',
  onClose,
  onServerActivated,
}) => {
  const servers = useMobileStore((s) => s.servers);
  const activeServer = useMobileStore((s) => s.activeServer);
  const setServers = useMobileStore((s) => s.setServers);

  const [urlInput, setUrlInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<CapabilitiesProbeResult | null>(null);
  const [acceptInsecureHttp, setAcceptInsecureHttp] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showAddForm, setShowAddForm] = useState(mode === 'onboarding' || servers.length === 0);

  const handleProbe = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setProbeResult(null);
    setAcceptInsecureHttp(false);
    setProbing(true);
    try {
      const result = await probeServerCapabilities(urlInput);
      setProbeResult(result);
    } finally {
      setProbing(false);
    }
  };

  const handleSaveServer = async () => {
    if (!probeResult?.ok) return;
    if (probeResult.insecureHttp && !acceptInsecureHttp) return;
    setSaving(true);
    try {
      const friendlyName =
        nameInput.trim() ||
        probeResult.normalizedUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const id = makeServerIdFromUrl(probeResult.normalizedUrl);
      const list = await addOrUpdateServer({
        id,
        name: friendlyName,
        url: probeResult.normalizedUrl,
        active: true,
        lastConnectedAt: new Date().toISOString(),
      });
      setServers(list);
      const activated = list.find((s) => s.id === id) ?? list.find((s) => s.active);
      setUrlInput('');
      setNameInput('');
      setProbeResult(null);
      setAcceptInsecureHttp(false);
      setShowAddForm(false);
      if (activated) onServerActivated?.(activated);
      onClose?.();
    } finally {
      setSaving(false);
    }
  };

  const handleSwitch = async (server: ServerConfig) => {
    const activated = await setActiveServer(server);
    if (!activated) return;
    const next = servers.map((s) => ({
      ...s,
      active: s.id === activated.id,
      lastConnectedAt: s.id === activated.id ? activated.lastConnectedAt : s.lastConnectedAt,
    }));
    setServers(next);
    onServerActivated?.(activated);
    onClose?.();
  };

  const handleRemove = async (serverId: string) => {
    const next = await removeServer(serverId);
    setServers(next);
    if (next.length === 0) setShowAddForm(true);
  };

  return (
    <div
      className={
        mode === 'onboarding'
          ? 'fixed inset-0 z-50 flex flex-col justify-between bg-background text-foreground px-5 overflow-y-auto'
          : 'fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm p-0 sm:p-4'
      }
      style={
        mode === 'onboarding'
          ? {
              paddingTop: 'max(1.5rem, env(safe-area-inset-top))',
              paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))',
            }
          : undefined
      }
    >
      <div
        className={
          mode === 'onboarding'
            ? 'w-full max-w-md mx-auto space-y-6 my-auto py-4'
            : 'w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl border bg-card text-card-foreground shadow-2xl p-5 space-y-4 max-h-[90vh] overflow-y-auto'
        }
        style={
          mode === 'switcher'
            ? { paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }
            : undefined
        }
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <Cloud className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight">
                {mode === 'onboarding' ? 'Conectar a NexDrive' : 'Servidores NexDrive'}
              </h1>
              <p className="text-xs text-muted-foreground">
                {mode === 'onboarding'
                  ? 'Introduce la URL de tu servidor autoalojado'
                  : 'Cambia o añade instancias autoalojadas'}
              </p>
            </div>
          </div>
          {mode === 'switcher' && onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar"
              className="p-2 rounded-full hover:bg-accent text-muted-foreground"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Saved Servers List */}
        {servers.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
              Servidores guardados
            </p>
            <div className="space-y-2">
              {servers.map((srv) => {
                const isActive = activeServer?.id === srv.id || srv.active;
                return (
                  <div
                    key={srv.id}
                    className={`flex items-center justify-between gap-2 p-3 rounded-xl border transition-colors ${
                      isActive
                        ? 'border-primary/60 bg-primary/5'
                        : 'border-border bg-card hover:bg-accent/50'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void handleSwitch(srv)}
                      className="flex items-center gap-3 min-w-0 flex-1 text-left"
                    >
                      <Server
                        className={`w-4 h-4 shrink-0 ${
                          isActive ? 'text-primary' : 'text-muted-foreground'
                        }`}
                      />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold truncate">{srv.name}</p>
                        <p className="text-[11px] text-muted-foreground truncate">{srv.url}</p>
                      </div>
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
                      {isActive && (
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-primary/15 text-primary">
                          Activo
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRemove(srv.id)}
                        title="Eliminar servidor"
                        className="p-2 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Toggle add server button in switcher */}
        {!showAddForm && (
          <button
            type="button"
            onClick={() => setShowAddForm(true)}
            className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl border border-dashed border-border hover:bg-accent/50 text-sm font-medium"
          >
            <Plus className="w-4 h-4" />
            Añadir otro servidor
          </button>
        )}

        {/* Probe & Add Form */}
        {showAddForm && (
          <form onSubmit={handleProbe} className="space-y-3 rounded-2xl border bg-card/80 p-4">
            <div className="space-y-1.5">
              <label htmlFor="nexdrive-server-url" className="text-xs font-medium">
                URL del servidor
              </label>
              <div className="relative">
                <Globe className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="nexdrive-server-url"
                  type="text"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="https://drive.tudominio.es o http://192.168.1.20:8080"
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.target.value);
                    if (probeResult) setProbeResult(null);
                  }}
                  className="w-full min-h-[44px] pl-9 pr-3 rounded-xl border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="nexdrive-server-name" className="text-xs font-medium">
                Nombre descriptivo (opcional)
              </label>
              <input
                id="nexdrive-server-name"
                type="text"
                placeholder="Ej. Casa, Oficina, Servidor personal"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
              />
            </div>

            <button
              type="submit"
              disabled={probing || !urlInput.trim()}
              className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-secondary text-secondary-foreground font-medium text-sm disabled:opacity-50"
            >
              {probing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Comprobando /api/v1/capabilities...
                </>
              ) : (
                'Comprobar servidor'
              )}
            </button>

            {/* Probe error */}
            {probeResult && !probeResult.ok && (
              <div className="flex items-start gap-2.5 p-3 rounded-xl bg-destructive/10 border border-destructive/30 text-destructive text-xs">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{probeResult.error}</span>
              </div>
            )}

            {/* Probe success */}
            {probeResult?.ok && (
              <div className="space-y-3 pt-1">
                <div className="flex items-start gap-2.5 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold">Servidor NexDrive verificado</p>
                    <p className="opacity-90 break-all">{probeResult.normalizedUrl}</p>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {probeResult.capabilities?.require_2fa_all_users && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-[10px] font-medium">
                          <ShieldCheck className="w-3 h-3" /> 2FA obligatorio
                        </span>
                      )}
                      {probeResult.capabilities?.qr_login_enabled && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-[10px] font-medium">
                          Login QR
                        </span>
                      )}
                      {probeResult.capabilities?.office_enabled && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-[10px] font-medium">
                          Office
                        </span>
                      )}
                      {(probeResult.capabilities?.oauth_providers?.length ?? 0) > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-[10px] font-medium">
                          OAuth: {probeResult.capabilities?.oauth_providers?.join(', ')}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Non-HTTPS warning */}
                {probeResult.insecureHttp && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/40 text-amber-800 dark:text-amber-300 text-xs space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-semibold">Conexión HTTP no cifrada</p>
                        <p className="opacity-90">
                          {probeResult.isPrivateHost
                            ? 'Red local (LAN) detectada. Recomendamos HTTPS incluso en LAN cuando sea posible.'
                            : 'Estás conectando por HTTP en Internet. Tus credenciales y archivos viajarán sin cifrado TLS.'}
                        </p>
                      </div>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer pt-1">
                      <input
                        type="checkbox"
                        checked={acceptInsecureHttp}
                        onChange={(e) => setAcceptInsecureHttp(e.target.checked)}
                        className="rounded border-amber-500"
                      />
                      <span>Entiendo el riesgo y deseo continuar con HTTP</span>
                    </label>
                  </div>
                )}

                <button
                  type="button"
                  disabled={saving || (probeResult.insecureHttp && !acceptInsecureHttp)}
                  onClick={() => void handleSaveServer()}
                  className="w-full min-h-[44px] rounded-xl bg-primary text-primary-foreground font-semibold text-sm disabled:opacity-50"
                >
                  {saving ? 'Guardando...' : 'Guardar y conectar'}
                </button>
              </div>
            )}
          </form>
        )}
      </div>

      {mode === 'onboarding' && (
        <p className="text-[11px] text-center text-muted-foreground pt-4">
          Tus tokens se almacenan cifrados en Android Keystore / iOS Keychain.
        </p>
      )}
    </div>
  );
};
