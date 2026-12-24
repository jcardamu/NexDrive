import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Download,
  FilePlus2,
  Loader2,
  RefreshCw,
  Save,
  Share2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { formatRelativeDate, getFileExtension } from '@/lib/format';
import { useAuthStore } from '@/stores/authStore';
import {
  isLegacyOfficeFile,
  useCapabilitiesStore,
} from '@/stores/capabilitiesStore';
import { useOfficeStore } from '@/stores/officeStore';
import { useThemeStore } from '@/stores/themeStore';
import { loadOnlyOfficeApi, type OnlyOfficeDocEditor } from './officeScriptLoader';
import type { DriveNode, OfficeEditorConfigResponse, OfficeEditorPresence } from '@/types/api';

interface OfficeStudioModalProps {
  node: DriveNode;
  canEdit: boolean;
  onClose: () => void;
  onNodeUpdated?: (node: DriveNode) => void;
  onShare?: (node: DriveNode) => void;
  onDownload?: (node: DriveNode) => void;
  /** Public share anonymous read-only preview props */
  publicShareToken?: string;
  publicAccessToken?: string;
}

const PREVENTIVE_FORCESAVE_LEAD_MS = 2 * 60 * 1000; // 2 min before session expiration

function resolveEffectiveDark(mode: 'light' | 'dark' | 'system'): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

function getInitials(name: string): string {
  const parts = (name || 'U').trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
}

const AVATAR_COLORS = [
  'bg-blue-600 text-white',
  'bg-emerald-600 text-white',
  'bg-amber-600 text-white',
  'bg-violet-600 text-white',
  'bg-rose-600 text-white',
  'bg-cyan-600 text-white',
];

export const OfficeStudioModal: React.FC<OfficeStudioModalProps> = ({
  node,
  canEdit,
  onClose,
  onNodeUpdated,
  onShare,
  onDownload,
  publicShareToken,
  publicAccessToken,
}) => {
  const queryClient = useQueryClient();
  const isPublic = Boolean(publicShareToken);
  const effectiveCanEdit = !isPublic && canEdit && !isLegacyOfficeFile(node.name);
  const isLegacy = isLegacyOfficeFile(node.name);

  const themeMode = useThemeStore((s) => s.mode);
  const sessionExpiresAt = useAuthStore((s) => s.sessionExpiresAt);
  const officeEnabled = useCapabilitiesStore((s) => s.officeEnabled);
  const officeReady = useCapabilitiesStore((s) => s.officeReady);
  const officeSleeping = useCapabilitiesStore((s) => s.officeSleeping);
  const officeAutosleep = useCapabilitiesStore((s) => s.officeAutosleep);
  const fetchCapabilities = useCapabilitiesStore((s) => s.fetchCapabilities);
  const wakeRequestedRef = useRef(false);

  const sseEditors = useOfficeStore((s) => s.activeEditorsByNode[node.id]);
  const sseSaveState = useOfficeStore((s) => s.saveStateByNode[node.id]);
  const setActiveEditors = useOfficeStore((s) => s.setActiveEditors);
  const setSaveStatus = useOfficeStore((s) => s.setSaveStatus);
  const resetTransientSaveState = useOfficeStore((s) => s.resetTransientSaveState);

  const [configResp, setConfigResp] = useState<OfficeEditorConfigResponse | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [forcingSave, setForcingSave] = useState(false);
  const [converting, setConverting] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  // Inline rename state
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(node.name);
  const [savingName, setSavingName] = useState(false);

  const editorRef = useRef<OnlyOfficeDocEditor | null>(null);
  const forceSaveTimerRef = useRef<number | null>(null);
  const containerIdRef = useRef<string>(`nexdrive-office-${node.id.replace(/[^a-zA-Z0-9_-]/g, '')}`);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );

  // Reset stale transient "Guardando..." / "Error" state when opening a file
  useEffect(() => {
    resetTransientSaveState(node.id);
    setIsDirty(false);
    return () => {
      if (forceSaveTimerRef.current !== null) {
        window.clearTimeout(forceSaveTimerRef.current);
        forceSaveTimerRef.current = null;
      }
    };
  }, [node.id, resetTransientSaveState]);

  // Clear safety timer once SSE reports saved or error
  useEffect(() => {
    if (
      (sseSaveState?.status === 'saved' || sseSaveState?.status === 'error') &&
      forceSaveTimerRef.current !== null
    ) {
      window.clearTimeout(forceSaveTimerRef.current);
      forceSaveTimerRef.current = null;
      if (sseSaveState.status === 'saved') {
        setIsDirty(false);
      }
    }
  }, [sseSaveState?.status]);

  useEffect(() => {
    setNameDraft(node.name);
    setEditingName(false);
  }, [node.id, node.name]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Auto-wake sleeping ONLYOFFICE when a user opens a document, then poll every 3s until ready
  useEffect(() => {
    if (!officeEnabled || officeReady) {
      wakeRequestedRef.current = false;
      return;
    }
    let active = true;
    const wakeIfNeeded = async () => {
      if (wakeRequestedRef.current) return;
      wakeRequestedRef.current = true;
      try {
        if (isPublic) {
          // Public endpoint wakes ONLYOFFICE on backend when returning 503 OFFICE_STARTING
          await api.getPublicOfficeConfig(publicShareToken!, node.id, publicAccessToken);
        } else if (officeSleeping || officeAutosleep) {
          await api.wakeOfficeSuite();
        }
      } catch {
        // Ignore 503 OFFICE_STARTING — polling below will pick up readiness
      } finally {
        if (active) void fetchCapabilities();
      }
    };
    void wakeIfNeeded();
    const timer = window.setInterval(() => {
      if (active) void fetchCapabilities();
    }, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [
    officeEnabled,
    officeReady,
    officeSleeping,
    officeAutosleep,
    isPublic,
    publicShareToken,
    publicAccessToken,
    node.id,
    fetchCapabilities,
  ]);

  const isDark = resolveEffectiveDark(themeMode);

  // Fetch signed editor config once suite is ready (includes theme & type inside the signed JWT)
  const loadConfig = useCallback(async () => {
    if (!officeEnabled || !officeReady) return;
    setLoadingConfig(true);
    setLoadError(null);
    try {
      const uiOpts = {
        theme: (isDark ? 'dark' : 'light') as 'dark' | 'light',
        type: (isMobile ? 'mobile' : 'desktop') as 'mobile' | 'desktop',
      };
      const resp = isPublic
        ? await api.getPublicOfficeConfig(
            publicShareToken!,
            node.id,
            publicAccessToken,
            uiOpts
          )
        : await api.getOfficeConfig(
            node.id,
            effectiveCanEdit ? 'edit' : 'view',
            uiOpts
          );
      setConfigResp(resp);
      if (resp.active_editors && !isPublic) {
        setActiveEditors(node.id, resp.active_editors);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) {
        // Backend may still be booting ONLYOFFICE; refresh capabilities and wait
        void fetchCapabilities();
        setLoadError(null);
      } else if (err instanceof ApiError && err.status === 423) {
        setLoadError('Este archivo está en cuarentena de seguridad y no puede abrirse.');
      } else {
        setLoadError(
          err instanceof Error
            ? err.message
            : 'No se pudo obtener la configuración del editor ofimático.'
        );
      }
    } finally {
      setLoadingConfig(false);
    }
  }, [
    officeEnabled,
    officeReady,
    isPublic,
    publicShareToken,
    publicAccessToken,
    node.id,
    effectiveCanEdit,
    isDark,
    isMobile,
    setActiveEditors,
    fetchCapabilities,
  ]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  // Mount ONLYOFFICE DocEditor inside placeholder div without mutating signed JWT fields
  useEffect(() => {
    if (!configResp || !officeReady) return;
    let cancelled = false;

    const mount = async () => {
      setEditorReady(false);
      setLoadTimedOut(false);
      setLoadError(null);
      try {
        const docsApi = await loadOnlyOfficeApi(configResp.api_js_url);
        if (cancelled) return;

        // Destroy any previous instance cleanly
        if (editorRef.current?.destroyEditor) {
          try {
            editorRef.current.destroyEditor();
          } catch {
            // ignore teardown error
          }
          editorRef.current = null;
        }

        const rawConfig = (configResp.config ?? {}) as Record<string, unknown>;
        const mergedConfig: Record<string, unknown> = {
          ...rawConfig,
          width: '100%',
          height: '100%',
          ...(configResp.token ? { token: configResp.token } : {}),
          events: {
            onAppReady: () => {
              if (!cancelled) setEditorReady(true);
            },
            onDocumentReady: () => {
              if (!cancelled) setEditorReady(true);
            },
            onDocumentStateChange: (ev: { data?: boolean }) => {
              if (!cancelled) {
                const dirty = Boolean(ev?.data);
                setIsDirty(dirty);
                if (dirty) {
                  setSaveStatus(node.id, 'editing');
                }
              }
            },
            onError: (ev: { data?: { errorDescription?: string } }) => {
              if (cancelled) return;
              const desc = ev?.data?.errorDescription;
              setLoadError(desc || 'Error interno en el editor ONLYOFFICE.');
            },
          },
        };

        const instance = new docsApi.DocEditor(containerIdRef.current, mergedConfig);
        editorRef.current = instance;
      } catch (err) {
        if (cancelled) return;
        setLoadError(
          err instanceof Error ? err.message : 'No se pudo inicializar Office Studio.'
        );
      }
    };

    void mount();

    return () => {
      cancelled = true;
      if (editorRef.current?.destroyEditor) {
        try {
          editorRef.current.destroyEditor();
        } catch {
          // ignore teardown errors
        }
        editorRef.current = null;
      }
    };
  }, [configResp, officeReady, node.id, setSaveStatus]);

  // Non-intrusive fallback if ONLYOFFICE iframe takes too long (>25s) to signal readiness
  useEffect(() => {
    if (!configResp || !officeReady || editorReady || loadError) {
      setLoadTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setLoadTimedOut(true);
    }, 25_000);
    return () => window.clearTimeout(timer);
  }, [configResp, officeReady, editorReady, loadError]);

  const handleForceSave = useCallback(
    async (silent = false) => {
      if (isPublic || !effectiveCanEdit || forcingSave) return;
      if (forceSaveTimerRef.current !== null) {
        window.clearTimeout(forceSaveTimerRef.current);
        forceSaveTimerRef.current = null;
      }
      setForcingSave(true);
      setSaveStatus(node.id, 'saving');
      try {
        const res = await api.forceSaveOfficeDocument(node.id);
        if (res.error_code === 4) {
          setSaveStatus(node.id, 'saved');
          setIsDirty(false);
          if (!silent) {
            toast.info('No hay cambios pendientes por guardar');
          }
        } else if (res.requested) {
          if (!silent) {
            toast.success('Guardado solicitado a Office Studio');
          }
          // Safety fallback in case SSE event is missed
          forceSaveTimerRef.current = window.setTimeout(() => {
            forceSaveTimerRef.current = null;
            void queryClient.invalidateQueries({ queryKey: ['nodes'] });
            void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
            const cur = useOfficeStore.getState().saveStateByNode[node.id];
            if (cur?.status === 'saving') {
              setSaveStatus(node.id, 'idle');
            }
          }, 15_000);
        } else {
          setSaveStatus(node.id, 'idle');
          if (!silent) {
            toast.info('Office Studio no reportó cambios para guardar');
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error al forzar guardado';
        setSaveStatus(node.id, 'error', msg);
        if (!silent) {
          toast.error(msg);
        }
      } finally {
        setForcingSave(false);
      }
    },
    [isPublic, effectiveCanEdit, forcingSave, node.id, queryClient, setSaveStatus]
  );

  const handleBack = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['nodes'] });
    void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
    void queryClient.invalidateQueries({ queryKey: ['spaces'] });
    void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
    onClose();
  }, [queryClient, node.id, onClose]);

  // Preventive ForceSave 2 minutes before session expiration (Phase 3 sessionExpiresAt)
  useEffect(() => {
    if (isPublic || !effectiveCanEdit || !sessionExpiresAt || !officeReady) return;
    const expiresMs = Date.parse(sessionExpiresAt);
    if (Number.isNaN(expiresMs)) return;
    const triggerInMs = expiresMs - Date.now() - PREVENTIVE_FORCESAVE_LEAD_MS;
    if (triggerInMs <= 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      toast.info('Tu sesión expirará pronto. Guardando cambios preventivamente...');
      void handleForceSave(true);
    }, Math.min(triggerInMs, 24 * 60 * 60 * 1000));
    return () => window.clearTimeout(timer);
  }, [isPublic, effectiveCanEdit, sessionExpiresAt, officeReady, handleForceSave]);

  const handleRenameSubmit = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === node.name) {
      setNameDraft(node.name);
      setEditingName(false);
      return;
    }
    setSavingName(true);
    try {
      const updated = await api.updateNode(node.id, { name: trimmed });
      onNodeUpdated?.(updated);
      void queryClient.invalidateQueries({ queryKey: ['nodes'] });
      toast.success('Nombre actualizado');
      setEditingName(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo renombrar');
      setNameDraft(node.name);
      setEditingName(false);
    } finally {
      setSavingName(false);
    }
  };

  const handleConvertEditable = async () => {
    if (converting || isPublic) return;
    setConverting(true);
    try {
      const created = await api.convertOfficeEditable(node.id);
      await queryClient.invalidateQueries({ queryKey: ['nodes'] });
      toast.success(`Copia editable creada: ${created.name}`);
      onNodeUpdated?.(created);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo crear la copia editable'
      );
    } finally {
      setConverting(false);
    }
  };

  const activeEditors: OfficeEditorPresence[] = useMemo(
    () => sseEditors ?? configResp?.active_editors ?? [],
    [sseEditors, configResp?.active_editors]
  );

  const ext = getFileExtension(node.name).replace('.', '').toUpperCase();
  const displayVersionNumber =
    sseSaveState?.lastVersionNumber ?? configResp?.version_number ?? null;
  const versionBadge =
    displayVersionNumber && displayVersionNumber > 0
      ? `v${displayVersionNumber}`
      : null;

  const saveIndicator = (() => {
    if (isPublic || !effectiveCanEdit) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[11px] font-medium">
          Solo lectura
        </span>
      );
    }
    const status = sseSaveState?.status;
    if (status === 'saving' || forcingSave) {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
          <Loader2 className="w-3 h-3 animate-spin" />
          Guardando…
        </span>
      );
    }
    if (status === 'error') {
      return (
        <span
          className="inline-flex items-center gap-1 text-[11px] text-destructive font-medium"
          title={sseSaveState?.error}
        >
          <AlertCircle className="w-3 h-3" />
          Error al guardar
        </span>
      );
    }
    if (isDirty) {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-sky-600 dark:text-sky-400 font-medium">
          <Check className="w-3 h-3" />
          Cambios sin guardar
        </span>
      );
    }
    if (status === 'saved') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
          <CheckCircle2 className="w-3 h-3" />
          Guardado {sseSaveState?.lastSavedAt ? formatRelativeDate(sseSaveState.lastSavedAt) : ''}
        </span>
      );
    }
    if (status === 'editing') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-sky-600 dark:text-sky-400 font-medium">
          <Check className="w-3 h-3" />
          Sincronizado
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
        Autoguardado activo
      </span>
    );
  })();

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      {/* Compact NexDrive Office Studio Header */}
      <header className="h-12 px-2 sm:px-4 border-b bg-card flex items-center justify-between gap-1 sm:gap-2 shrink-0">
        <div className="flex items-center gap-1 sm:gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={handleBack}
            className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg hover:bg-accent text-xs font-medium shrink-0 min-h-[36px] sm:min-h-0"
            title="Volver"
            aria-label="Volver"
          >
            <ArrowLeft className="w-4 h-4 shrink-0" />
            <span className="hidden sm:inline">Volver</span>
          </button>

          <div className="h-5 w-px bg-border shrink-0 hidden sm:block" />

          {editingName && effectiveCanEdit ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleRenameSubmit();
              }}
              className="flex items-center gap-1 min-w-0 flex-1 max-w-sm"
            >
              <input
                autoFocus
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => void handleRenameSubmit()}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setNameDraft(node.name);
                    setEditingName(false);
                  }
                }}
                disabled={savingName}
                className="w-full px-2 py-1 rounded-md border bg-background text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </form>
          ) : (
            <button
              type="button"
              disabled={!effectiveCanEdit}
              onClick={() => effectiveCanEdit && setEditingName(true)}
              className={`text-xs sm:text-sm font-semibold truncate text-left ${
                effectiveCanEdit ? 'hover:bg-accent px-1.5 py-1 rounded-md cursor-text' : 'cursor-default'
              }`}
              title={effectiveCanEdit ? 'Haz clic para renombrar' : node.name}
            >
              {node.name}
            </button>
          )}

          {ext && (
            <span className="hidden md:inline-flex px-1.5 py-0.5 rounded bg-primary/10 text-primary text-[10px] font-bold shrink-0">
              {ext}
            </span>
          )}
          {versionBadge && (
            <span className="hidden md:inline-flex px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono text-[10px] shrink-0">
              {versionBadge}
            </span>
          )}

          <div className="hidden sm:flex items-center ml-1 shrink-0">{saveIndicator}</div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Active Co-editors Avatar Stack */}
          {!isPublic && activeEditors.length > 0 && (
            <div
              className="hidden md:flex items-center -space-x-1.5 mr-1"
              title={`Editando ahora: ${activeEditors.map((e) => e.name).join(', ')}`}
            >
              {activeEditors.slice(0, 4).map((ed, idx) => (
                <div
                  key={ed.user_id}
                  title={ed.name}
                  className={`w-6 h-6 rounded-full ring-2 ring-card flex items-center justify-center text-[10px] font-bold ${
                    AVATAR_COLORS[idx % AVATAR_COLORS.length]
                  }`}
                >
                  {getInitials(ed.name)}
                </div>
              ))}
              {activeEditors.length > 4 && (
                <div className="w-6 h-6 rounded-full ring-2 ring-card bg-muted text-foreground flex items-center justify-center text-[10px] font-semibold">
                  +{activeEditors.length - 4}
                </div>
              )}
            </div>
          )}

          {!isPublic && effectiveCanEdit && officeReady && (
            <button
              type="button"
              onClick={() => void handleForceSave(false)}
              disabled={forcingSave}
              className="inline-flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent disabled:opacity-50 shrink-0 min-w-[34px] min-h-[34px] sm:min-w-0 sm:min-h-0"
              title="Forzar guardado ahora"
              aria-label="Guardar"
            >
              {forcingSave ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              ) : (
                <Save className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline">Guardar</span>
            </button>
          )}

          {!isPublic && onShare && (
            <button
              type="button"
              onClick={() => onShare(node)}
              className="inline-flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:opacity-95 shrink-0 min-w-[34px] min-h-[34px] sm:min-w-0 sm:min-h-0"
              title="Compartir"
              aria-label="Compartir"
            >
              <Share2 className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Compartir</span>
            </button>
          )}

          {onDownload && (
            <button
              type="button"
              onClick={() => onDownload(node)}
              className="p-1.5 rounded-lg border hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[34px] min-h-[34px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
              title="Descargar archivo"
              aria-label="Descargar archivo"
            >
              <Download className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Legacy format read-only banner (.doc / .xls / .ppt) */}
      {isLegacy && (
        <div className="px-4 py-2 bg-amber-500/10 border-b border-amber-500/25 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300 font-medium">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            <span>Modo solo lectura (formato antiguo {ext})</span>
          </div>
          {!isPublic && canEdit && (
            <button
              type="button"
              onClick={() => void handleConvertEditable()}
              disabled={converting}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-amber-600 text-white font-semibold hover:bg-amber-700 disabled:opacity-50 transition-colors"
            >
              {converting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FilePlus2 className="w-3.5 h-3.5" />
              )}
              Crear copia editable
            </button>
          )}
        </div>
      )}

      {/* Main Editor Area */}
      <div className="relative flex-1 min-h-0 bg-muted/20">
        {!officeEnabled ? (
          <div className="h-full flex items-center justify-center p-6">
            <div className="max-w-md w-full rounded-2xl border bg-card p-7 text-center space-y-4 shadow-xl">
              <AlertCircle className="w-10 h-10 text-muted-foreground mx-auto" />
              <h2 className="text-base font-semibold">Suite ofimática desactivada</h2>
              <p className="text-xs text-muted-foreground">
                ONLYOFFICE no está habilitado en este servidor. Puedes descargar el archivo para abrirlo localmente.
              </p>
              {onDownload && (
                <button
                  type="button"
                  onClick={() => onDownload(node)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
                >
                  <Download className="w-4 h-4" />
                  Descargar archivo
                </button>
              )}
            </div>
          </div>
        ) : !officeReady ? (
          <div className="h-full flex items-center justify-center p-6">
            <div className="max-w-md w-full rounded-2xl border bg-card p-8 text-center space-y-4 shadow-xl">
              <div className="w-14 h-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mx-auto">
                <Loader2 className="w-7 h-7 animate-spin" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-base font-semibold">
                  {officeAutosleep || officeSleeping
                    ? 'Despertando Office Studio…'
                    : 'Iniciando Office Studio'}
                </h2>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {officeAutosleep || officeSleeping
                    ? 'ONLYOFFICE estaba en suspensión para ahorrar memoria (0 MB RAM) y se está arrancando automáticamente. El documento se abrirá en unos segundos…'
                    : 'La suite ofimática se está iniciando, espera unos segundos... Comprobando disponibilidad automáticamente cada 3 segundos.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void fetchCapabilities()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Reintentar ahora
              </button>
            </div>
          </div>
        ) : loadError ? (
          <div className="h-full flex items-center justify-center p-6">
            <div className="max-w-md w-full rounded-2xl border bg-card p-7 text-center space-y-4 shadow-xl">
              <AlertCircle className="w-10 h-10 text-destructive mx-auto" />
              <div className="space-y-1">
                <h2 className="text-base font-semibold">No se pudo abrir el documento</h2>
                <p className="text-xs text-muted-foreground">{loadError}</p>
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadConfig()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Reintentar
                </button>
                {onDownload && (
                  <button
                    type="button"
                    onClick={() => onDownload(node)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Descargar
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            {(loadingConfig || !editorReady) && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 p-4 bg-background/85 backdrop-blur-xs">
                {loadTimedOut ? (
                  <div className="max-w-sm w-full rounded-2xl border bg-card p-5 text-center space-y-3 shadow-lg">
                    <AlertTriangle className="w-7 h-7 text-amber-500 mx-auto" />
                    <div className="space-y-1">
                      <h3 className="text-sm font-semibold">
                        Office Studio está tardando en cargar
                      </h3>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        El editor aún no ha respondido. Si estás en la app móvil y el visor queda bloqueado, comprueba que el servidor (<span className="font-mono">app-proxy</span>) esté actualizado para permitir el embebido móvil.
                      </p>
                    </div>
                    <div className="flex flex-wrap justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setLoadTimedOut(false);
                          void loadConfig();
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Reintentar
                      </button>
                      {onDownload && (
                        <button
                          type="button"
                          onClick={() => onDownload(node)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Descargar
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                    <Loader2 className="w-7 h-7 animate-spin text-primary" />
                    <p className="text-xs text-muted-foreground text-center">
                      {loadingConfig ? 'Preparando sesión segura...' : 'Cargando editor ofimático...'}
                    </p>
                  </>
                )}
              </div>
            )}
            <div id={containerIdRef.current} className="w-full h-full" />
          </>
        )}
      </div>
    </div>
  );
};
