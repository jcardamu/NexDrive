import { create } from 'zustand';
import { api } from '@/api/client';
import type {
  BgRemoverProfile,
  BgRemoverStatus,
  CapabilitiesResponse,
  OAuthProvider,
} from '@/types/api';

export const CANONICAL_OFFICE_EXTENSIONS = [
  'docx',
  'xlsx',
  'pptx',
  'odt',
  'ods',
  'odp',
  'rtf',
  'doc',
  'xls',
  'ppt',
  'csv',
] as const;

export const LEGACY_OFFICE_EXTENSIONS = new Set(['.doc', '.xls', '.ppt']);

export const TEMPLATE_SOURCE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);

export function normalizeExtension(extOrFilename: string): string {
  const lower = (extOrFilename || '').trim().toLowerCase();
  if (!lower) return '';
  if (lower.includes('.')) {
    const idx = lower.lastIndexOf('.');
    if (idx === lower.length - 1) return '';
    return lower.slice(idx + 1);
  }
  return lower;
}

export function isLegacyOfficeFile(filename: string): boolean {
  const ext = normalizeExtension(filename);
  return ext !== '' && LEGACY_OFFICE_EXTENSIONS.has(`.${ext}`);
}

export function isTemplateEligibleFile(filename: string): boolean {
  const ext = normalizeExtension(filename);
  return ext !== '' && TEMPLATE_SOURCE_EXTENSIONS.has(`.${ext}`);
}

export function isKnownOfficeExtension(filename: string): boolean {
  const ext = normalizeExtension(filename);
  return (CANONICAL_OFFICE_EXTENSIONS as readonly string[]).includes(ext);
}

export interface CapabilitiesState {
  loaded: boolean;
  loading: boolean;
  officeEnabled: boolean;
  officeReady: boolean;
  officeStarting: boolean;
  officeSleeping: boolean;
  officeAutosleep: boolean;
  markdownEditorEnabled: boolean;
  pdfStudioEnabled: boolean;
  imageStudioEnabled: boolean;
  converterEnabled: boolean;
  antivirusEnabled: boolean;
  bgRemoverEnabled: boolean;
  bgRemoverServiceEnabled: boolean;
  bgRemoverStatus: BgRemoverStatus;
  bgRemoverDefaultProfile: BgRemoverProfile;
  bgRemoverAutosleepMinutes: number;
  bgRemoverBrowserFallback: boolean;
  officeExtensions: string[];
  oauthProviders: OAuthProvider[];
  require2faAllUsers: boolean;
  qrLoginEnabled: boolean;
  smtpConfigured: boolean;
  mobileApiEnabled: boolean;
  mfaTrustDays: number;
  lastFetchedAt: number | null;
  error: string | null;
  setCapabilities: (caps: CapabilitiesResponse) => void;
  resetCapabilities: () => void;
  fetchCapabilities: () => Promise<CapabilitiesResponse | null>;
  isOfficeExtension: (extOrFilename: string) => boolean;
}

const DEFAULT_FLAGS = {
  loaded: false,
  loading: false,
  officeEnabled: false,
  officeReady: false,
  officeStarting: false,
  officeSleeping: false,
  officeAutosleep: false,
  markdownEditorEnabled: true,
  pdfStudioEnabled: true,
  imageStudioEnabled: true,
  converterEnabled: true,
  antivirusEnabled: false,
  bgRemoverEnabled: false,
  bgRemoverServiceEnabled: false,
  bgRemoverStatus: 'disabled' as BgRemoverStatus,
  bgRemoverDefaultProfile: 'balanced' as BgRemoverProfile,
  bgRemoverAutosleepMinutes: 15,
  bgRemoverBrowserFallback: false,
  officeExtensions: [] as string[],
  oauthProviders: [] as OAuthProvider[],
  require2faAllUsers: false,
  qrLoginEnabled: false,
  smtpConfigured: false,
  mobileApiEnabled: false,
  mfaTrustDays: 7,
  lastFetchedAt: null as number | null,
  error: null as string | null,
};

type CapabilitiesListener = (state: {
  officeEnabled: boolean;
  officeReady: boolean;
  officeExtensions: string[];
}) => void;

const listeners = new Set<CapabilitiesListener>();

export function subscribeCapabilities(listener: CapabilitiesListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitCapabilities(state: {
  officeEnabled: boolean;
  officeReady: boolean;
  officeExtensions: string[];
}): void {
  for (const fn of listeners) {
    try {
      fn(state);
    } catch {
      // keep store resilient
    }
  }
}

let inFlightPromise: Promise<CapabilitiesResponse | null> | null = null;

export const useCapabilitiesStore = create<CapabilitiesState>((set, get) => ({
  ...DEFAULT_FLAGS,
  setCapabilities: (caps) => {
    const officeEnabled = Boolean(caps.office_enabled);
    const officeReady = Boolean(officeEnabled && caps.office_ready);
    const officeAutosleep = Boolean(officeEnabled && caps.office_autosleep);
    const officeSleeping = Boolean(officeEnabled && caps.office_sleeping && !officeReady);
    // CRITICAL: Keep officeStarting=false while sleeping so App.tsx never polls at idle.
    const officeStarting = Boolean(
      officeEnabled && !officeSleeping && (caps.office_starting || !caps.office_ready)
    );
    const officeExtensions = officeEnabled
      ? (caps.office_extensions ?? []).map((e) => normalizeExtension(e)).filter(Boolean)
      : [];

    set({
      loaded: true,
      loading: false,
      officeEnabled,
      officeReady,
      officeStarting,
      officeSleeping,
      officeAutosleep,
      markdownEditorEnabled: caps.markdown_editor_enabled !== false,
      pdfStudioEnabled: caps.pdf_studio_enabled !== false,
      imageStudioEnabled: caps.image_studio_enabled !== false,
      converterEnabled: Boolean(caps.converter_enabled),
      antivirusEnabled: Boolean(caps.antivirus_enabled),
      bgRemoverEnabled: Boolean(caps.bg_remover_enabled),
      bgRemoverServiceEnabled: Boolean(caps.bg_remover_service_enabled),
      bgRemoverStatus: caps.bg_remover_status ?? 'disabled',
      bgRemoverDefaultProfile: caps.bg_remover_default_profile ?? 'balanced',
      bgRemoverAutosleepMinutes:
        typeof caps.bg_remover_autosleep_minutes === 'number' &&
        Number.isFinite(caps.bg_remover_autosleep_minutes)
          ? Math.max(0, Math.floor(caps.bg_remover_autosleep_minutes))
          : 15,
      bgRemoverBrowserFallback: Boolean(caps.bg_remover_browser_fallback),
      officeExtensions,
      oauthProviders: Array.isArray(caps.oauth_providers) ? caps.oauth_providers : [],
      require2faAllUsers: Boolean(caps.require_2fa_all_users),
      qrLoginEnabled: Boolean(caps.qr_login_enabled),
      smtpConfigured: Boolean(caps.smtp_configured),
      mobileApiEnabled: Boolean(caps.mobile_api_enabled),
      mfaTrustDays:
        typeof caps.mfa_trust_days === 'number' && Number.isFinite(caps.mfa_trust_days)
          ? Math.max(0, Math.floor(caps.mfa_trust_days))
          : 7,
      lastFetchedAt: Date.now(),
      error: null,
    });

    emitCapabilities({ officeEnabled, officeReady, officeExtensions });
  },
  resetCapabilities: () => {
    set({ ...DEFAULT_FLAGS });
    emitCapabilities({ officeEnabled: false, officeReady: false, officeExtensions: [] });
  },
  fetchCapabilities: async () => {
    if (inFlightPromise) return inFlightPromise;
    set({ loading: true });
    inFlightPromise = (async () => {
      try {
        const caps = await api.getCapabilities();
        get().setCapabilities(caps);
        return caps;
      } catch (err) {
        // Fail-safe graceful degradation: never block the UI when capabilities cannot load
        set({
          loaded: true,
          loading: false,
          officeEnabled: false,
          officeReady: false,
          officeStarting: false,
          markdownEditorEnabled: true,
          pdfStudioEnabled: true,
          imageStudioEnabled: true,
          officeExtensions: [],
          lastFetchedAt: Date.now(),
          error: err instanceof Error ? err.message : 'No se pudieron cargar las capacidades',
        });
        emitCapabilities({ officeEnabled: false, officeReady: false, officeExtensions: [] });
        return null;
      } finally {
        inFlightPromise = null;
      }
    })();
    return inFlightPromise;
  },
  isOfficeExtension: (extOrFilename) => {
    const { officeEnabled, officeExtensions } = get();
    if (!officeEnabled) return false;
    const ext = normalizeExtension(extOrFilename);
    if (!ext) return false;
    return officeExtensions.includes(ext);
  },
}));
