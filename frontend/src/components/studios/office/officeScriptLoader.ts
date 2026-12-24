import { getApiBaseUrl, isNativeApp } from '@/lib/platform';

export interface WopiPostMessage<T = Record<string, unknown>> {
  MessageId: string;
  SendTime: number;
  Values?: T;
}

export interface ActionSaveOptions {
  dontTerminateEdit?: boolean;
  dontSaveIfUnmodified?: boolean;
  notify?: boolean;
}

/**
 * Returns the active server origin (without `/api/v1` or trailing slash) when running
 * inside a native Capacitor shell, or an empty string on same-origin web.
 */
export function resolveServerOrigin(): string {
  if (!isNativeApp()) return '';
  return getApiBaseUrl().replace(/\/api\/v1\/?$/, '').replace(/\/+$/, '');
}

/**
 * Resolves a Collabora Online WOPI `action_url` safely:
 * - Relative paths starting with `/` (and NOT `//`) are kept relative on web,
 *   and prefixed with the active server origin on native mobile.
 * - Absolute URLs are accepted ONLY if they match the expected origin
 *   (current `window.location.origin` on web, or active server origin on mobile).
 * - Invalid / untrusted URLs return `''`.
 */
export function resolveOfficeActionUrl(actionUrl: string): string {
  const trimmed = (actionUrl || '').trim();
  if (!trimmed) return '';

  // Reject protocol-relative URLs (e.g. "//evil.com/cool.html")
  if (trimmed.startsWith('//')) return '';

  const nativeOrigin = resolveServerOrigin();

  if (trimmed.startsWith('/')) {
    return nativeOrigin ? `${nativeOrigin}${trimmed}` : trimmed;
  }

  // Absolute URL: validate protocol & origin against expected server origin
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    const expectedOrigin =
      nativeOrigin ||
      (typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin.replace(/\/+$/, '')
        : '');
    if (!expectedOrigin || parsed.origin !== expectedOrigin) {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

/**
 * Returns the strict origin expected for Collabora Online WOPI `postMessage`
 * communication (both inbound event validation and outbound `targetOrigin`).
 */
export function getOfficeExpectedOrigin(resolvedActionUrl: string): string {
  const trimmed = (resolvedActionUrl || '').trim();
  if (!trimmed) return '';

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).origin;
    } catch {
      return '';
    }
  }

  const nativeOrigin = resolveServerOrigin();
  if (nativeOrigin) {
    try {
      return new URL(nativeOrigin).origin;
    } catch {
      return '';
    }
  }

  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return '';
}

/**
 * Strict origin verification for inbound WOPI `postMessage` events.
 */
export function isAllowedOfficeOrigin(eventOrigin: string, expectedOrigin: string): boolean {
  if (!eventOrigin || !expectedOrigin) return false;
  return eventOrigin === expectedOrigin;
}

/**
 * Serializes a WOPI PostMessage envelope as JSON string for Collabora Online.
 */
export function serializeWopiMessage(
  messageId: string,
  values: Record<string, unknown> = {},
  sendTime = Date.now()
): string {
  const payload: WopiPostMessage = {
    MessageId: messageId,
    SendTime: sendTime,
    Values: values,
  };
  return JSON.stringify(payload);
}

/**
 * Safely parses an inbound WOPI PostMessage payload from Collabora Online.
 * Returns `null` if the payload is malformed or missing a valid `MessageId`.
 */
export function parseWopiMessage(data: unknown): WopiPostMessage | null {
  let raw: unknown = data;
  if (typeof data === 'string') {
    if (!data.trim()) return null;
    try {
      raw = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.MessageId !== 'string' || !obj.MessageId.trim()) {
    return null;
  }
  const values =
    obj.Values && typeof obj.Values === 'object' && !Array.isArray(obj.Values)
      ? (obj.Values as Record<string, unknown>)
      : undefined;
  return {
    MessageId: obj.MessageId,
    SendTime: typeof obj.SendTime === 'number' ? obj.SendTime : 0,
    Values: values,
  };
}

export function buildHostPostmessageReadyMessage(sendTime = Date.now()): string {
  return serializeWopiMessage('Host_PostmessageReady', {}, sendTime);
}

export function buildActionSaveMessage(
  opts: ActionSaveOptions = {},
  sendTime = Date.now()
): string {
  return serializeWopiMessage(
    'Action_Save',
    {
      DontTerminateEdit: opts.dontTerminateEdit ?? true,
      DontSaveIfUnmodified: opts.dontSaveIfUnmodified ?? true,
      Notify: opts.notify ?? true,
    },
    sendTime
  );
}

export function buildActionCloseMessage(sendTime = Date.now()): string {
  return serializeWopiMessage('Action_Close', {}, sendTime);
}

/**
 * Collabora Online `App_LoadingStatus` values indicating the editor frame/document
 * is interactive enough to dismiss the loading overlay.
 */
export const INTERACTIVE_LOADING_STATUSES = new Set([
  'Frame_Ready',
  'View_Added',
  'Doc_Layer_Loaded',
  'Document_Loaded',
]);

export interface AppLoadingStatusAction {
  sendPostMessageReady: boolean;
  markEditorReady: boolean;
  failed: boolean;
  errorMessage?: string;
}

/**
 * Classifies an inbound Collabora Online `App_LoadingStatus` payload into UI actions.
 */
export function classifyAppLoadingStatus(
  values?: Record<string, unknown>
): AppLoadingStatusAction {
  const status = typeof values?.Status === 'string' ? values.Status : '';
  if (status === 'Failed') {
    const detail =
      (typeof values?.Error === 'string' && values.Error.trim()) ||
      (typeof values?.Message === 'string' && values.Message.trim()) ||
      (typeof values?.Reason === 'string' && values.Reason.trim()) ||
      (typeof values?.errorMsg === 'string' && values.errorMsg.trim()) ||
      '';
    return {
      sendPostMessageReady: false,
      markEditorReady: false,
      failed: true,
      errorMessage: detail
        ? `Collabora Online no pudo cargar el documento: ${detail}`
        : 'Collabora Online no pudo cargar el documento. Inténtalo de nuevo.',
    };
  }

  return {
    sendPostMessageReady: status === 'Frame_Ready' || status === 'Document_Loaded',
    markEditorReady: INTERACTIVE_LOADING_STATUSES.has(status),
    failed: false,
  };
}

/**
 * Formats an error thrown by the office wake endpoint into a user-readable message.
 * Returns `null` for HTTP 503 (`OFFICE_STARTING`), which is an expected transitional state
 * handled by capability polling.
 */
export function formatOfficeWakeError(err: unknown): string | null {
  if (
    err &&
    typeof err === 'object' &&
    'status' in err &&
    (err as { status?: unknown }).status === 503
  ) {
    return null;
  }

  if (err instanceof Error) {
    const trimmed = err.message.trim();
    if (trimmed) return trimmed;
  }

  if (
    err &&
    typeof err === 'object' &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
  ) {
    return `Error al despertar Collabora Online (HTTP ${(err as { status: number }).status}).`;
  }

  return 'No se pudo despertar Collabora Online. Comprueba el estado del servidor.';
}
