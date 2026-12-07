import { describe, expect, test } from 'bun:test';
import { isSecretKey, maskConfigSecrets, dropMaskedSecrets, corsOrigins } from '../../../src/core/secrets';

describe('secrets in the API', () => {
  test('credentials are recognised, ordinary settings are not', () => {
    for (const k of ['RD_ACCESS_TOKEN', 'TORBOX_API_KEY', 'RD_WEBDAV_PASSWORD', 'TRAKT_CLIENT_SECRET', 'DISCORD_WEBHOOK_URL', 'SEERR_AUTH', 'RD_DOWNLOAD_TOKENS']) expect(isSecretKey(k)).toBe(true);
    for (const k of ['PLEX_URL', 'MOUNT_BASE', 'PROVIDERS', 'TOKEN_RESET_TIMEZONE', 'PLEX_MOUNT_DIR']) expect(isSecretKey(k)).toBe(false);
  });

  test('config listings show only the last 4 characters', () => {
    const out = maskConfigSecrets({ RD_ACCESS_TOKEN: { value: 'abcdefghijklmnopWXYZ' }, PLEX_URL: { value: 'http://plex' }, TORBOX_API_KEY: { value: '' } } as any) as any;
    expect(out.RD_ACCESS_TOKEN.value).toBe('••••WXYZ');
    expect(out.RD_ACCESS_TOKEN.secret).toBe(true);
    expect(out.PLEX_URL.value).toBe('http://plex');
    expect(out.TORBOX_API_KEY.value).toBe('');
  });

  test('saving a form with masked keys leaves the real keys alone', () => {
    expect(dropMaskedSecrets({ RD_ACCESS_TOKEN: '••••WXYZ', TORBOX_API_KEY: 'new-key', PLEX_URL: 'http://x' })).toEqual({ TORBOX_API_KEY: 'new-key', PLEX_URL: 'http://x' });
  });

  test('no cross-origin access unless configured', () => {
    expect(corsOrigins(undefined)).toBe(false);
    expect(corsOrigins('*')).toBe(true);
    expect(corsOrigins('https://a.example, https://b.example')).toEqual(['https://a.example', 'https://b.example']);
  });
});
