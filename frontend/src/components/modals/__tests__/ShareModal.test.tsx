import { describe, expect, it } from 'vitest';
import { resolvePublicShareUrl } from '../ShareModal';

describe('resolvePublicShareUrl', () => {
  it('prefers backend non-localhost url and appends encoded filename when missing', () => {
    const url = resolvePublicShareUrl(
      {
        token: 'abc123TOKEN',
        url: 'https://cardamu02nexdrive.duckdns.org/s/abc123TOKEN',
      },
      'mi archivo.txt',
      'https://cardamu02nexdrive.duckdns.org',
      'https://cardamu02nexdrive.duckdns.org',
      'http://localhost'
    );
    expect(url).toBe('https://cardamu02nexdrive.duckdns.org/s/abc123TOKEN/mi%20archivo.txt');
  });

  it('keeps backend url if it already includes the filename segment', () => {
    const url = resolvePublicShareUrl(
      {
        token: 'abc123TOKEN',
        url: 'https://cardamu02nexdrive.duckdns.org/s/abc123TOKEN/archivo.txt',
      },
      'archivo.txt',
      'https://cardamu02nexdrive.duckdns.org',
      'http://localhost',
      'http://localhost'
    );
    expect(url).toBe('https://cardamu02nexdrive.duckdns.org/s/abc123TOKEN/archivo.txt');
  });

  it('never emits http://localhost when system public_url is configured (mobile/LAN)', () => {
    const url = resolvePublicShareUrl(
      {
        token: 'tok42',
        url: 'http://localhost:8080/s/tok42',
      },
      'archivo.txt',
      'https://cardamu02nexdrive.duckdns.org',
      'https://cardamu02nexdrive.duckdns.org',
      'http://localhost'
    );
    expect(url).toBe('https://cardamu02nexdrive.duckdns.org/s/tok42/archivo.txt');
  });

  it('falls back to Capacitor apiBaseUrl origin when link.url and systemStatus are localhost/missing', () => {
    const url = resolvePublicShareUrl(
      {
        token: 'tok99',
        url: '',
      },
      'foto.png',
      undefined,
      'https://cardamu02nexdrive.duckdns.org/api/v1',
      'http://localhost'
    );
    expect(url).toBe('https://cardamu02nexdrive.duckdns.org/s/tok99/foto.png');
  });
});
