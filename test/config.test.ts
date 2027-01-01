import { describe, expect, it } from 'vitest';
import { CLAUDE_CALLBACK, CHATGPT_CALLBACK, loadConfig } from '../src/config.js';

const good = {
  PUBLIC_URL: 'https://mail.example.dev/',
  OWNER_PASSWORD: 'a'.repeat(20),
  TOKEN_SIGNING_KEY: 'b'.repeat(40),
  ICLOUD_USERNAME: 'someone@icloud.com',
  ICLOUD_APP_PASSWORD: 'abcd-efgh-ijkl-mnop'
};

describe('loadConfig', () => {
  it('uses iCloud defaults', () => {
    const c = loadConfig(good);
    expect(c.publicUrl).toBe('https://mail.example.dev');
    expect(c.imap).toMatchObject({ host: 'imap.mail.me.com', port: 993, secure: true });
    expect(c.allowedRedirectUris).toEqual([CLAUDE_CALLBACK, CHATGPT_CALLBACK]);
  });
  it('refuses unsafe settings', () => {
    expect(() => loadConfig({ ...good, PUBLIC_URL: 'http://mail.example.dev' })).toThrow(/https/);
    expect(() => loadConfig({ ...good, OWNER_PASSWORD: 'short' })).toThrow(/16 characters/);
    expect(() => loadConfig({ ...good, TOKEN_SIGNING_KEY: 'short' })).toThrow(/32 characters/);
    expect(() => loadConfig({ ...good, IMAP_SECURE: 'false' })).toThrow(/only allowed for a local/);
    expect(() => loadConfig({ ...good, ICLOUD_APP_PASSWORD: '' })).toThrow(/ICLOUD_APP_PASSWORD/);
  });
  it('trims values and accepts the edge cases', () => {
    const c = loadConfig({ ...good, PUBLIC_URL: 'http://127.0.0.1:8080//', ICLOUD_USERNAME: ' alex ', TOKEN_SIGNING_KEY: 'k'.repeat(32), IMAP_HOST: ' localhost ', IMAP_SECURE: 'FALSE' });
    expect(c.publicUrl).toBe('http://127.0.0.1:8080');
    expect(c.imap).toMatchObject({ user: 'alex', host: 'localhost', secure: false });
    expect(loadConfig({ ...good, IMAP_HOST: '127.0.0.1', IMAP_SECURE: 'false' }).imap.secure).toBe(false);
    expect(loadConfig(good)).toMatchObject({ accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 2_592_000, port: 8080 });
    expect(() => loadConfig({ ...good, TOKEN_SIGNING_KEY: 'k'.repeat(31) })).toThrow(/32 characters/);
    expect(() => loadConfig({ ...good, EXTRA_REDIRECT_URIS: 'not a url' })).toThrow();
  });
  it('adds extra redirect URIs for Claude Code', () => {
    const c = loadConfig({ ...good, EXTRA_REDIRECT_URIS: 'http://localhost/callback, http://127.0.0.1/callback' });
    expect(c.allowedRedirectUris).toHaveLength(4);
  });
  it('reads the rate limit and connection cap, with defaults', () => {
    expect(loadConfig(good)).toMatchObject({ rateLimitPerMinute: 60, imapMaxConnections: 3 });
    expect(loadConfig({ ...good, MCP_RATE_LIMIT_PER_MINUTE: ' 120 ', IMAP_MAX_CONNECTIONS: '1' })).toMatchObject({ rateLimitPerMinute: 120, imapMaxConnections: 1 });
    expect(loadConfig({ ...good, MCP_RATE_LIMIT_PER_MINUTE: '  ' }).rateLimitPerMinute).toBe(60);
    for (const bad of ['0', '-5', '1.5', 'lots']) {
      expect(() => loadConfig({ ...good, IMAP_MAX_CONNECTIONS: bad }), bad).toThrow('IMAP_MAX_CONNECTIONS must be a whole number of 1 or more');
    }
    expect(() => loadConfig({ ...good, MCP_RATE_LIMIT_PER_MINUTE: '0' })).toThrow('MCP_RATE_LIMIT_PER_MINUTE must be a whole number of 1 or more');
  });
});
