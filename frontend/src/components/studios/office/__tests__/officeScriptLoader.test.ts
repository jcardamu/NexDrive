// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  resetOnlyOfficeLoaderForTests,
  resolveOnlyOfficeScriptUrl,
} from '@/components/studios/office/officeScriptLoader';
import { registerPlatformAdapter, resetPlatformAdapter } from '@/lib/platform';

describe('officeScriptLoader.resolveOnlyOfficeScriptUrl', () => {
  afterEach(() => {
    resetPlatformAdapter();
    resetOnlyOfficeLoaderForTests();
  });

  it('keeps relative same-origin path on web and rejects external absolute URLs', () => {
    expect(resolveOnlyOfficeScriptUrl('/office/web-apps/apps/api/documents/api.js')).toBe(
      '/office/web-apps/apps/api/documents/api.js'
    );
    expect(resolveOnlyOfficeScriptUrl('https://attacker.example.com/api.js')).toBe(
      '/office/web-apps/apps/api/documents/api.js'
    );
  });

  it('prepends active server origin on native mobile', () => {
    registerPlatformAdapter({
      isNativeApp: () => true,
      getPlatform: () => 'android',
      getApiBaseUrl: () => 'http://192.168.1.220:8090/api/v1',
    });

    expect(resolveOnlyOfficeScriptUrl('/office/web-apps/apps/api/documents/api.js')).toBe(
      'http://192.168.1.220:8090/office/web-apps/apps/api/documents/api.js'
    );
    expect(resolveOnlyOfficeScriptUrl('https://attacker.example.com/evil.js')).toBe(
      'http://192.168.1.220:8090/office/web-apps/apps/api/documents/api.js'
    );
  });
});
