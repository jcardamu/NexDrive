// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildActionCloseMessage,
  buildActionSaveMessage,
  buildHostPostmessageReadyMessage,
  classifyAppLoadingStatus,
  formatOfficeWakeError,
  getOfficeExpectedOrigin,
  isAllowedOfficeOrigin,
  parseWopiMessage,
  resolveOfficeActionUrl,
  serializeWopiMessage,
} from '@/components/studios/office/officeScriptLoader';
import { ApiError } from '@/api/client';
import { registerPlatformAdapter, resetPlatformAdapter } from '@/lib/platform';

describe('officeScriptLoader Collabora WOPI helpers', () => {
  afterEach(() => {
    resetPlatformAdapter();
  });

  describe('resolveOfficeActionUrl', () => {
    it('keeps relative path on web and rejects external or protocol-relative URLs', () => {
      const actionUrl =
        '/office/browser/6a89a2c/cool.html?WOPISrc=http%3A%2F%2Fapp%3A8080%2Fapi%2Fv1%2Fwopi%2Ffiles%2F123';
      expect(resolveOfficeActionUrl(actionUrl)).toBe(actionUrl);
      expect(resolveOfficeActionUrl('https://attacker.example.com/cool.html')).toBe('');
      expect(resolveOfficeActionUrl('//attacker.example.com/cool.html')).toBe('');
      expect(resolveOfficeActionUrl('javascript:alert(1)')).toBe('');
      expect(resolveOfficeActionUrl('')).toBe('');
    });

    it('accepts same-origin absolute URL on web', () => {
      const sameOrigin = `${window.location.origin}/office/browser/abc/cool.html?WOPISrc=foo`;
      expect(resolveOfficeActionUrl(sameOrigin)).toBe(sameOrigin);
    });

    it('prepends active server origin on native mobile and rejects foreign origins', () => {
      registerPlatformAdapter({
        isNativeApp: () => true,
        getPlatform: () => 'android',
        getApiBaseUrl: () => 'http://192.168.1.220:8090/api/v1',
      });

      const rel =
        '/office/browser/6a89a2c/cool.html?WOPISrc=http%3A%2F%2Fapp%3A8080%2Fapi%2Fv1%2Fwopi%2Ffiles%2F123&lang=es';
      expect(resolveOfficeActionUrl(rel)).toBe(`http://192.168.1.220:8090${rel}`);
      expect(
        resolveOfficeActionUrl('http://192.168.1.220:8090/office/browser/abc/cool.html')
      ).toBe('http://192.168.1.220:8090/office/browser/abc/cool.html');
      expect(resolveOfficeActionUrl('https://attacker.example.com/cool.html')).toBe('');
      expect(resolveOfficeActionUrl('//attacker.example.com/cool.html')).toBe('');
    });
  });

  describe('origin validation', () => {
    it('computes expected origin for relative web and native absolute URLs', () => {
      expect(getOfficeExpectedOrigin('/office/browser/abc/cool.html')).toBe(
        window.location.origin
      );
      expect(
        getOfficeExpectedOrigin('http://192.168.1.220:8090/office/browser/abc/cool.html')
      ).toBe('http://192.168.1.220:8090');
      expect(getOfficeExpectedOrigin('')).toBe('');
    });

    it('performs strict origin equality checks', () => {
      expect(
        isAllowedOfficeOrigin('http://192.168.1.220:8090', 'http://192.168.1.220:8090')
      ).toBe(true);
      expect(
        isAllowedOfficeOrigin('http://192.168.1.220:8091', 'http://192.168.1.220:8090')
      ).toBe(false);
      expect(
        isAllowedOfficeOrigin('https://192.168.1.220:8090', 'http://192.168.1.220:8090')
      ).toBe(false);
      expect(isAllowedOfficeOrigin('', 'http://192.168.1.220:8090')).toBe(false);
      expect(isAllowedOfficeOrigin('null', 'http://192.168.1.220:8090')).toBe(false);
    });
  });

  describe('WOPI postMessage serialization & parsing', () => {
    it('serializes Host_PostmessageReady, Action_Save and Action_Close envelopes', () => {
      const ts = 1700000000000;
      expect(JSON.parse(buildHostPostmessageReadyMessage(ts))).toEqual({
        MessageId: 'Host_PostmessageReady',
        SendTime: ts,
        Values: {},
      });

      expect(JSON.parse(buildActionSaveMessage(undefined, ts))).toEqual({
        MessageId: 'Action_Save',
        SendTime: ts,
        Values: {
          DontTerminateEdit: true,
          DontSaveIfUnmodified: true,
          Notify: true,
        },
      });

      expect(
        JSON.parse(
          buildActionSaveMessage(
            { dontTerminateEdit: false, dontSaveIfUnmodified: false, notify: true },
            ts
          )
        )
      ).toEqual({
        MessageId: 'Action_Save',
        SendTime: ts,
        Values: {
          DontTerminateEdit: false,
          DontSaveIfUnmodified: false,
          Notify: true,
        },
      });

      expect(JSON.parse(buildActionCloseMessage(ts))).toEqual({
        MessageId: 'Action_Close',
        SendTime: ts,
        Values: {},
      });
    });

    it('parses valid JSON strings and plain objects and rejects malformed inputs', () => {
      const raw = serializeWopiMessage(
        'App_LoadingStatus',
        { Status: 'Document_Loaded' },
        1234
      );
      expect(parseWopiMessage(raw)).toEqual({
        MessageId: 'App_LoadingStatus',
        SendTime: 1234,
        Values: { Status: 'Document_Loaded' },
      });

      expect(
        parseWopiMessage({
          MessageId: 'Doc_ModifiedStatus',
          SendTime: 5678,
          Values: { Modified: true },
        })
      ).toEqual({
        MessageId: 'Doc_ModifiedStatus',
        SendTime: 5678,
        Values: { Modified: true },
      });

      expect(parseWopiMessage('')).toBeNull();
      expect(parseWopiMessage('{invalid json')).toBeNull();
      expect(parseWopiMessage('null')).toBeNull();
      expect(parseWopiMessage('[]')).toBeNull();
      expect(parseWopiMessage({ SendTime: 1 })).toBeNull();
      expect(parseWopiMessage({ MessageId: '   ' })).toBeNull();
      expect(parseWopiMessage(42)).toBeNull();
    });
  });

  describe('classifyAppLoadingStatus', () => {
    it('clears overlay on Frame_Ready, View_Added, Doc_Layer_Loaded, and Document_Loaded', () => {
      expect(classifyAppLoadingStatus({ Status: 'Frame_Ready' })).toEqual({
        sendPostMessageReady: true,
        markEditorReady: true,
        failed: false,
      });
      expect(classifyAppLoadingStatus({ Status: 'View_Added' })).toEqual({
        sendPostMessageReady: false,
        markEditorReady: true,
        failed: false,
      });
      expect(classifyAppLoadingStatus({ Status: 'Doc_Layer_Loaded' })).toEqual({
        sendPostMessageReady: false,
        markEditorReady: true,
        failed: false,
      });
      expect(classifyAppLoadingStatus({ Status: 'Document_Loaded' })).toEqual({
        sendPostMessageReady: true,
        markEditorReady: true,
        failed: false,
      });
    });

    it('reports failure with detail or fallback message on Failed status', () => {
      expect(
        classifyAppLoadingStatus({ Status: 'Failed', Error: 'WOPI lock conflict' })
      ).toEqual({
        sendPostMessageReady: false,
        markEditorReady: false,
        failed: true,
        errorMessage: 'Collabora Online no pudo cargar el documento: WOPI lock conflict',
      });
      expect(classifyAppLoadingStatus({ Status: 'Failed' })).toEqual({
        sendPostMessageReady: false,
        markEditorReady: false,
        failed: true,
        errorMessage: 'Collabora Online no pudo cargar el documento. Inténtalo de nuevo.',
      });
    });

    it('ignores unknown or missing status values', () => {
      expect(classifyAppLoadingStatus({ Status: 'Unknown_Status' })).toEqual({
        sendPostMessageReady: false,
        markEditorReady: false,
        failed: false,
      });
      expect(classifyAppLoadingStatus(undefined)).toEqual({
        sendPostMessageReady: false,
        markEditorReady: false,
        failed: false,
      });
    });
  });

  describe('formatOfficeWakeError', () => {
    it('returns null for expected 503 OFFICE_STARTING errors', () => {
      const err503 = new ApiError(503, 'OFFICE_STARTING', 'Collabora starting');
      expect(formatOfficeWakeError(err503)).toBeNull();
    });

    it('returns readable messages for non-503 ApiError and generic errors', () => {
      expect(
        formatOfficeWakeError(new ApiError(502, 'BAD_GATEWAY', 'Docker proxy unreachable'))
      ).toBe('Docker proxy unreachable');
      expect(formatOfficeWakeError(new ApiError(500, 'INTERNAL', ''))).toBe(
        'Error al despertar Collabora Online (HTTP 500).'
      );
      expect(
        formatOfficeWakeError(new ApiError(401, 'UNAUTHORIZED', 'Sesión expirada'))
      ).toBe('Sesión expirada');
      expect(formatOfficeWakeError(new Error('Network offline'))).toBe('Network offline');
      expect(formatOfficeWakeError('unexpected')).toBe(
        'No se pudo despertar Collabora Online. Comprueba el estado del servidor.'
      );
    });
  });
});
