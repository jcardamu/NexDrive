import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Download,
  Eye,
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
import {
  buildActionSaveMessage,
  buildHostPostmessageReadyMessage,
  classifyAppLoadingStatus,
  formatOfficeWakeError,
  getOfficeExpectedOrigin,
  isAllowedOfficeOrigin,
  parseWopiMessage,
  resolveOfficeActionUrl,
} from './officeScriptLoader';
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
const IFRAME_COURTESY_READY_MS = 4_000; // Courtesy fallback after iframe onLoad if Document_Loaded never arrives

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
  const markSaved = useOfficeStore((s) => s.markSaved);
  const resetTransientSaveState = useOfficeStore((s) => s.resetTransientSaveState);

  const [configResp, setConfigResp] = useState<OfficeEditorConfigResponse | null>(null);
  const [submitSeq, setSubmitSeq] = useState(0);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [retryingWake, setRetryingWake] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [forcingSave, setForcingSave] = useState(false);
  const [converting, setConverting] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  // Inline rename state
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(node.name);
  const [savingName, setSavingName] = useState(false);

  const formRef = useRef<HTMLFormElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const isMountedRef = useRef(true);
  const formSubmittedRef = useRef(false);
  const postMessageReadyRef = useRef(false);
  const manualSavePendingRef = useRef(false);
  const forceSaveTimerRef = useRef<number | null>(null);
  const iframeCourtesyTimerRef = useRef<number | null>(null);
  const iframeName = useMemo(
    () => `nexdrive-office-frame-${node.id.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [node.id]
  );
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );

  const fullActionUrl = useMemo(
    () => (configResp?.action_url ? resolveOfficeActionUrl(configResp.action_url) : ''),
    [configResp?.action_url]
  );
  const expectedOrigin = useMemo(
    () => getOfficeExpectedOrigin(fullActionUrl),
    [fullActionUrl]
  );
  const wopiAccessToken = configResp?.wopi_access_token ?? '';
  const wopiAccessTokenTtl = configResp?.wopi_access_token_ttl ?? 0;

  const clearForceSaveTimer = useCallback(() => {
    if (forceSaveTimerRef.current !== null) {
      window.clearTimeout(forceSaveTimerRef.current);
      forceSaveTimerRef.current = null;
    }
  }, []);

  const clearIframeCourtesyTimer = useCallback(() => {
    if (iframeCourtesyTimerRef.current !== null) {
      window.clearTimeout(iframeCourtesyTimerRef.current);
      iframeCourtesyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearIframeCourtesyTimer();
    };
  }, [clearIframeCourtesyTimer]);

  // Reset stale transient "Guardando..." / "Error" state when opening a file
  useEffect(() => {
    resetTransientSaveState(node.id);
    setIsDirty(false);
    manualSavePendingRef.current = false;
    postMessageReadyRef.current = false;
    formSubmittedRef.current = false;
    clearIframeCourtesyTimer();
    return () => {
      clearForceSaveTimer();
      clearIframeCourtesyTimer();
    };
  }, [node.id, resetTransientSaveState, clearForceSaveTimer, clearIframeCourtesyTimer]);

  // Clear safety timer once SSE reports saved or error
  useEffect(() => {
    if (sseSaveState?.status === 'saved' || sseSaveState?.status === 'error') {
      clearForceSaveTimer();
      setForcingSave(false);
      if (sseSaveState.status === 'saved') {
        setIsDirty(false);
      }
    }
  }, [sseSaveState?.status, clearForceSaveTimer]);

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

  const triggerWake = useCallback(
    async (force = false) => {
      if (force) {
        wakeRequestedRef.current = false;
        setWakeError(null);
      }
      const shouldWake = isPublic || force || officeSleeping || officeAutosleep;
      if (!shouldWake) {
        if (isMountedRef.current) {
          void fetchCapabilities();
        }
        return;
      }
      if (wakeRequestedRef.current) return;
      wakeRequestedRef.current = true;
      setWakeError(null);
      if (force) {
        setRetryingWake(true);
      }
      try {
        if (isPublic) {
          // Public endpoint wakes Collabora Online on backend when returning 503 OFFICE_STARTING
          await api.getPublicOfficeConfig(publicShareToken!, node.id, publicAccessToken);
        } else {
          await api.wakeOfficeSuite();
        }
      } catch (err) {
        // Ignore 503 OFFICE_STARTING — polling below will pick up readiness; surface any other failure
        const msg = formatOfficeWakeError(err);
        if (msg && isMountedRef.current) {
          setWakeError(msg);
        }
      } finally {
        if (isMountedRef.current) {
          if (force) {
            setRetryingWake(false);
          }
          void fetchCapabilities();
        }
      }
    },
    [
      isPublic,
      publicShareToken,
      node.id,
      publicAccessToken,
      officeSleeping,
      officeAutosleep,
      fetchCapabilities,
    ]
  );

  // Auto-wake sleeping Collabora Online when a user opens a document, then poll every 3s until ready
  useEffect(() => {
    if (!officeEnabled || officeReady) {
      wakeRequestedRef.current = false;
      setWakeError(null);
      return;
    }
    let active = true;
    void triggerWake(false);
    const timer = window.setInterval(() => {
      if (active) void fetchCapabilities();
    }, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [officeEnabled, officeReady, triggerWake, fetchCapabilities]);

  const isDark = resolveEffectiveDark(themeMode);

  // Fetch WOPI editor config once suite is ready (token is posted via hidden form, never in URL)
  const loadConfig = useCallback(async () => {
    if (!officeEnabled || !officeReady) return;
    clearIframeCourtesyTimer();
    formSubmittedRef.current = false;
    setLoadingConfig(true);
    setLoadError(null);
    setEditorReady(false);
    setLoadTimedOut(false);
    postMessageReadyRef.current = false;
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

      if (!resp.action_url || !resp.wopi_access_token) {
        setConfigResp(null);
        setLoadError(
          'La configuración del servidor no incluye los parámetros WOPI de Collabora Online.'
        );
        return;
      }

      const resolved = resolveOfficeActionUrl(resp.action_url);
      if (!resolved) {
        setConfigResp(null);
        setLoadError(
          'La URL de Collabora Online devuelta por el servidor no es válida o no pertenece a este origen.'
        );
        return;
      }

      setConfigResp(resp);
      setSubmitSeq((n) => n + 1);
      if (resp.active_editors && !isPublic) {
        setActiveEditors(node.id, resp.active_editors);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) {
        // Backend may still be booting Collabora Online or it went back to sleep;
        // reset wake guard so the wake effect re-triggers if capabilities show !officeReady.
        wakeRequestedRef.current = false;
        void fetchCapabilities();
        setLoadError(null);
      } else if (err instanceof ApiError && err.status === 423) {
        setLoadError('Este archivo está en cuarentena de seguridad y no puede abrirse.');
      } else {
        setLoadError(
          err instanceof Error
            ? err.message
            : 'No se pudo obtener la configuración del editor Collabora Online.'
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
    clearIframeCourtesyTimer,
  ]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  // Submit the hidden WOPI POST form into the target iframe whenever a fresh config is ready
  useEffect(() => {
    if (!officeReady || !fullActionUrl || !wopiAccessToken || submitSeq === 0) return;
    const form = formRef.current;
    if (!form) return;
    clearIframeCourtesyTimer();
    setEditorReady(false);
    setLoadTimedOut(false);
    postMessageReadyRef.current = false;
    formSubmittedRef.current = true;
    form.submit();
  }, [officeReady, fullActionUrl, wopiAccessToken, wopiAccessTokenTtl, submitSeq, clearIframeCourtesyTimer]);

  // Clear courtesy timer as soon as editorReady or loadError is reached
  useEffect(() => {
    if (editorReady || loadError) {
      clearIframeCourtesyTimer();
    }
  }, [editorReady, loadError, clearIframeCourtesyTimer]);

  const handleIframeLoad = useCallback(() => {
    // Ignore the initial about:blank load before the WOPI POST form has been submitted
    if (!formSubmittedRef.current || !expectedOrigin) return;

    const targetWindow = iframeRef.current?.contentWindow;
    if (targetWindow) {
      try {
        targetWindow.postMessage(buildHostPostmessageReadyMessage(), expectedOrigin);
      } catch {
        // Cross-origin or detached iframe; courtesy timer below still ensures overlay clears
      }
    }

    clearIframeCourtesyTimer();
    iframeCourtesyTimerRef.current = window.setTimeout(() => {
      iframeCourtesyTimerRef.current = null;
      if (isMountedRef.current) {
        setEditorReady(true);
        setLoadTimedOut(false);
      }
    }, IFRAME_COURTESY_READY_MS);
  }, [expectedOrigin, clearIframeCourtesyTimer]);

  // Non-intrusive fallback if Collabora Online iframe takes too long (>25s) to signal readiness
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

  const handleBack = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['nodes'] });
    void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
    void queryClient.invalidateQueries({ queryKey: ['spaces'] });
    void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
    onClose();
  }, [queryClient, node.id, onClose]);

  // Collabora Online WOPI postMessage protocol listener
  useEffect(() => {
    if (typeof window === 'undefined' || !expectedOrigin) return;

    const sendToCollabora = (payload: string) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow) return false;
      targetWindow.postMessage(payload, expectedOrigin);
      return true;
    };

    const handleMessage = (event: MessageEvent) => {
      if (!isAllowedOfficeOrigin(event.origin, expectedOrigin)) return;
      if (
        iframeRef.current?.contentWindow &&
        event.source &&
        event.source !== iframeRef.current.contentWindow
      ) {
        return;
      }

      const msg = parseWopiMessage(event.data);
      if (!msg) return;

      switch (msg.MessageId) {
        case 'App_LoadingStatus': {
          const action = classifyAppLoadingStatus(msg.Values);
          if (action.failed) {
            clearIframeCourtesyTimer();
            setLoadingConfig(false);
            setEditorReady(false);
            setLoadTimedOut(false);
            setLoadError(
              action.errorMessage ||
                'Collabora Online no pudo cargar el documento. Inténtalo de nuevo.'
            );
            break;
          }
          if (action.sendPostMessageReady) {
            postMessageReadyRef.current = true;
            sendToCollabora(buildHostPostmessageReadyMessage());
          }
          if (action.markEditorReady) {
            clearIframeCourtesyTimer();
            setEditorReady(true);
            setLoadTimedOut(false);
          }
          break;
        }
        case 'Doc_ModifiedStatus': {
          const modified = Boolean(msg.Values?.Modified);
          setIsDirty(modified);
          if (modified) {
            setSaveStatus(node.id, 'editing');
          }
          break;
        }
        case 'Action_Save_Resp': {
          clearForceSaveTimer();
          setForcingSave(false);
          const success = Boolean(msg.Values?.success);
          const result =
            typeof msg.Values?.result === 'string' ? msg.Values.result : undefined;
          const errorMsg =
            typeof msg.Values?.errorMsg === 'string' ? msg.Values.errorMsg : undefined;
          const wasManual = manualSavePendingRef.current;
          manualSavePendingRef.current = false;

          if (success) {
            setIsDirty(false);
            markSaved(node.id, undefined, new Date().toISOString());
            void queryClient.invalidateQueries({ queryKey: ['nodes'] });
            void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
            if (wasManual) {
              if (result === 'unmodified') {
                toast.info('No hay cambios pendientes por guardar');
              } else {
                toast.success('Documento guardado en NexDrive');
              }
            }
          } else if (result === 'unmodified') {
            setIsDirty(false);
            setSaveStatus(node.id, 'saved');
            if (wasManual) {
              toast.info('No hay cambios pendientes por guardar');
            }
          } else {
            const errText = errorMsg || 'Error al guardar en Collabora Online';
            setSaveStatus(node.id, 'error', errText);
            if (wasManual) {
              toast.error(errText);
            }
          }
          break;
        }
        case 'UI_Close':
        case 'Action_Close': {
          handleBack();
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [
    expectedOrigin,
    node.id,
    queryClient,
    setSaveStatus,
    markSaved,
    clearForceSaveTimer,
    clearIframeCourtesyTimer,
    handleBack,
  ]);

  const handleForceSave = useCallback(
    async (silent = false) => {
      if (isPublic || !effectiveCanEdit || forcingSave) return;

      const targetWindow = iframeRef.current?.contentWindow;
      const canPostSave = Boolean(
        targetWindow && (editorReady || postMessageReadyRef.current) && expectedOrigin
      );

      if (!canPostSave) {
        if (!silent) {
          toast.info('El editor aún se está cargando. Espera unos segundos para guardar.');
        }
        return;
      }

      clearForceSaveTimer();
      manualSavePendingRef.current = !silent;
      setForcingSave(true);
      setSaveStatus(node.id, 'saving');

      try {
        targetWindow!.postMessage(
          buildActionSaveMessage({
            dontTerminateEdit: true,
            dontSaveIfUnmodified: true,
            notify: true,
          }),
          expectedOrigin
        );

        // Safety fallback in case Action_Save_Resp is missed
        forceSaveTimerRef.current = window.setTimeout(() => {
          forceSaveTimerRef.current = null;
          manualSavePendingRef.current = false;
          setForcingSave(false);
          void queryClient.invalidateQueries({ queryKey: ['nodes'] });
          void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
          const cur = useOfficeStore.getState().saveStateByNode[node.id];
          if (cur?.status === 'saving') {
            setSaveStatus(node.id, 'idle');
          }
        }, 15_000);
      } catch (err) {
        manualSavePendingRef.current = false;
        setForcingSave(false);
        const msg = err instanceof Error ? err.message : 'Error al solicitar guardado';
        setSaveStatus(node.id, 'error', msg);
        if (!silent) {
          toast.error(msg);
        }
      }
    },
    [
      isPublic,
      effectiveCanEdit,
      forcingSave,
      editorReady,
      expectedOrigin,
      clearForceSaveTimer,
      node.id,
      queryClient,
      setSaveStatus,
    ]
  );

  // Preventive Save 2 minutes before session expiration (Phase 3 sessionExpiresAt)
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
              title="Guardar cambios"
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
                Collabora Online no está habilitado en este servidor. Puedes descargar el archivo para abrirlo localmente.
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
                    ? 'Collabora Online estaba en suspensión para ahorrar memoria (0 MB RAM) y se está arrancando automáticamente. El documento se abrirá en unos segundos…'
                    : 'La suite ofimática se está iniciando, espera unos segundos... Comprobando disponibilidad automáticamente cada 3 segundos.'}
                </p>
              </div>
              {wakeError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-left text-xs text-destructive"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 min-w-0">
                    <p className="font-semibold">Error al despertar Office Studio</p>
                    <p className="break-words text-destructive/90">{wakeError}</p>
                  </div>
                </div>
              )}
              <button
                type="button"
                disabled={retryingWake}
                onClick={() => void triggerWake(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${retryingWake ? 'animate-spin' : ''}`} />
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
                          clearIframeCourtesyTimer();
                          setEditorReady(true);
                          setLoadTimedOut(false);
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        Ver editor
                      </button>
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
                      {loadingConfig
                        ? 'Preparando sesión segura...'
                        : 'Cargando Collabora Online...'}
                    </p>
                  </>
                )}
              </div>
            )}

            {/* Hidden WOPI POST form: keeps access_token out of browser URL */}
            {fullActionUrl && wopiAccessToken && (
              <form
                ref={formRef}
                method="POST"
                action={fullActionUrl}
                target={iframeName}
                className="hidden"
              >
                <input type="hidden" name="access_token" value={wopiAccessToken} />
                <input
                  type="hidden"
                  name="access_token_ttl"
                  value={String(wopiAccessTokenTtl)}
                />
              </form>
            )}

            <iframe
              ref={iframeRef}
              name={iframeName}
              title={`Collabora Online - ${node.name}`}
              onLoad={handleIframeLoad}
              allow="clipboard-read; clipboard-write"
              className="w-full h-full border-0 bg-background"
            />
          </>
        )}
      </div>
    </div>
  );
};
