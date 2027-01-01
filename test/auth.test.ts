import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { OwnerOAuthProvider, SCOPE } from '../src/auth.js';
import { CLAUDE_CALLBACK, CHATGPT_CALLBACK } from '../src/config.js';
import { OWNER_PASSWORD, pkce, startTestServer, type TestServer } from './server.js';

const HOUR = 3600_000;
let t: TestServer;

beforeAll(async () => {
  t = await startTestServer({ EXTRA_REDIRECT_URIS: 'http://localhost/callback,http://127.0.0.1/callback' });
});

afterAll(async () => {
  await t?.close();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Moves only Date (jose and the limiter read it), so sockets and timers keep working. */
const later = (ms: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
};

const codeFrom = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('code')!;

async function freshCode(clientId: string, extra: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const { consent } = await t.authorizeAndConsent(clientId, challenge, OWNER_PASSWORD, extra);
  return { code: codeFrom(consent), verifier, consent };
}

describe('ChatGPT OAuth compatibility', () => {
  it('advertises exact RFC 9207 issuer and supports the stable callback', async () => {
    const as = await (await fetch(`${t.base}/.well-known/oauth-authorization-server`)).json();
    const prm = await (await fetch(`${t.base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(as.authorization_response_iss_parameter_supported).toBe(true);
    expect(prm.authorization_servers).toEqual([as.issuer]);
    const { tokens } = await t.signIn({ redirect: CHATGPT_CALLBACK });
    expect(tokens.access_token).toEqual(expect.any(String));
    const { body: client } = await t.register(CHATGPT_CALLBACK);
    const { page } = await t.authorize(client.client_id, pkce().challenge, {
      redirect_uri: CHATGPT_CALLBACK,
      code_challenge_method: 'invalid'
    });
    const error = new URL(page.headers.get('location')!);
    expect(error.searchParams.get('error')).toBe('invalid_request');
    expect(error.searchParams.get('iss')).toBe(as.issuer);
  });
});

describe('registration', () => {
  it('refuses unsupported auth methods and bad redirect lists', async () => {
    const basic = await t.register(CLAUDE_CALLBACK, 'client_secret_basic');
    expect(basic.status).toBe(400);
    expect(basic.body).toEqual({ error: 'invalid_client_metadata', error_description: 'token_endpoint_auth_method must be "none" or "client_secret_post"' });
    const post = async (redirect_uris: string[]) =>
      fetch(`${t.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris, token_endpoint_auth_method: 'none' }) });
    expect((await post([])).status).toBe(400);
    expect((await post(Array(6).fill(CLAUDE_CALLBACK))).status).toBe(400);
    expect((await post(Array(5).fill(CLAUDE_CALLBACK))).status).toBe(201);
    const mixed = await post([CLAUDE_CALLBACK, 'https://evil.example/cb']);
    expect(mixed.status).toBe(400);
    expect((await mixed.json()).error_description).toMatch(/^redirect_uris must be Claude’s callback/);
  });

  it('defaults to client_secret_post when no method is given', async () => {
    const res = await fetch(`${t.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK] }) });
    const body = await res.json();
    expect(body.token_endpoint_auth_method).toBe('client_secret_post');
    expect(body.client_secret).toEqual(expect.any(String));
    expect(body.client_secret_expires_at).toBe(0);
  });

  it('keeps the client name short', async () => {
    const res = await fetch(`${t.base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'N'.repeat(200), redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'none' })
    });
    const { client_id } = await res.json();
    const client = await t.provider.clientsStore.getClient(client_id);
    expect(client?.client_name).toBe('N'.repeat(80));
    expect(client).toMatchObject({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
    expect(client?.client_secret).toBeUndefined();
  });

  it('only accepts client ids it signed', async () => {
    const store = t.provider.clientsStore;
    const key = t.config.tokenSigningKey;
    const sign = (body: string) => `mcpc.${body}.${createHmac('sha256', key).update(`client:${body}`).digest('base64url')}`;
    const good = (await t.register()).body.client_id as string;
    expect(await store.getClient(good)).toBeDefined();
    expect(await store.getClient(good.replace(/^mcpc\./, 'mcpx.'))).toBeUndefined();
    expect(await store.getClient(`${good}.extra`)).toBeUndefined();
    expect(await store.getClient(good.slice(0, -1))).toBeUndefined();
    expect(await store.getClient(sign(Buffer.from('not json').toString('base64url')))).toBeUndefined();
    const payload = (r: string[]) => Buffer.from(JSON.stringify({ id: 'x', r, m: 'none', t: 1 })).toString('base64url');
    expect(await store.getClient(sign(payload(['https://evil.example/cb'])))).toBeUndefined();
    expect((await store.getClient(sign(payload([CLAUDE_CALLBACK, 'https://evil.example/cb']))))?.redirect_uris).toEqual([CLAUDE_CALLBACK]);
  });
});

describe('authorize', () => {
  it('sends a resource mismatch back to the client as invalid_target, keeping state', async () => {
    const { body: client } = await t.register();
    const { page } = await t.authorize(client.client_id, pkce().challenge, { resource: 'https://other.example/mcp' });
    expect(page.status).toBe(302);
    const loc = new URL(page.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(CLAUDE_CALLBACK);
    expect(loc.searchParams.get('error')).toBe('invalid_target');
    expect(loc.searchParams.get('error_description')).toBe(`This server only serves ${t.base}/mcp`);
    expect(loc.searchParams.get('state')).toBe('xyz');
    expect(loc.searchParams.get('code')).toBeNull();
  });

  it('accepts the resource with a trailing slash, and works without state or resource', async () => {
    const { body: client } = await t.register();
    const slash = await t.authorize(client.client_id, pkce().challenge, { resource: `${t.base}/mcp/` });
    expect(slash.page.status).toBe(200);
    const params = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: CLAUDE_CALLBACK, code_challenge: pkce().challenge, code_challenge_method: 'S256' });
    const page = await fetch(`${t.base}/authorize?${params}`, { redirect: 'manual' });
    const req = /name="req" value="([^"]+)"/.exec(await page.text())![1].replace(/&amp;/g, '&');
    const res = await t.consent(req);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.searchParams.has('state')).toBe(false);
    expect(loc.searchParams.get('code')).toEqual(expect.any(String));
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('a mismatched resource without state adds no state', async () => {
    const { body: client } = await t.register();
    const params = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: CLAUDE_CALLBACK, code_challenge: pkce().challenge, code_challenge_method: 'S256', resource: 'https://other.example/mcp' });
    const page = await fetch(`${t.base}/authorize?${params}`, { redirect: 'manual' });
    expect(new URL(page.headers.get('location')!).searchParams.has('state')).toBe(false);
  });

  it('names the app on the consent page, escaped, or says "An app"', async () => {
    const named = await fetch(`${t.base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: `<b>Evil</b> & "Co" 'x'`, redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'none' })
    });
    const { html } = await t.authorize((await named.json()).client_id, pkce().challenge);
    expect(html).toContain('&lt;b&gt;Evil&lt;/b&gt; &amp; &quot;Co&quot; &#39;x&#39; wants to');
    const anon = await fetch(`${t.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'none' }) });
    const page = await t.authorize((await anon.json()).client_id, pkce().challenge);
    expect(page.html).toContain('An app wants to');
    expect(page.page.headers.get('cache-control')).toBe('no-store');
    expect(page.page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.html).not.toContain('class="err"');
  });
});

describe('consent', () => {
  it('rejects a request with missing fields', async () => {
    const res = await fetch(`${t.base}/oauth/consent`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('This sign-in request has expired. Start connecting again from Claude.');
  });

  it('refuses a form body over 16 kB', async () => {
    const res = await fetch(`${t.base}/oauth/consent`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `req=${'a'.repeat(20_000)}` });
    expect(res.status).toBe(413);
  });

  it('rejects an expired sign-in request', async () => {
    const { body: client } = await t.register();
    const { req } = await t.authorize(client.client_id, pkce().challenge);
    later(11 * 60_000);
    const res = await t.consent(req!);
    expect(res.status).toBe(400);
  });

  it('rejects a code or token offered as a sign-in request', async () => {
    const { client, tokens } = await t.signIn();
    expect((await t.consent(tokens.access_token)).status).toBe(400);
    const { code } = await freshCode(client.client_id);
    expect((await t.consent(code)).status).toBe(400);
  });

  it('rejects a request for a client that is no longer allowed', async () => {
    // Same signing key and address, but the restarted server no longer allows the loopback callback.
    const redirect = 'http://127.0.0.1:53682/callback';
    const { body: client } = await t.register(redirect);
    expect(client.client_id).toMatch(/^mcpc\./);
    const { req } = await t.authorize(client.client_id, pkce().challenge, { redirect_uri: redirect });
    const { port } = t;
    const key = t.config.tokenSigningKey;
    await t.close();
    // Let fetch's connection pool notice the old sockets closed before the new server takes the port.
    await new Promise(r => setTimeout(r, 100));
    const restarted = await startTestServer({ TOKEN_SIGNING_KEY: key, PUBLIC_URL: `http://localhost:${port}` }, { port });
    try {
      const res = await restarted.consent(req!);
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Unknown client.');
    } finally {
      await restarted.close();
      await new Promise(r => setTimeout(r, 100));
      t = await startTestServer({ EXTRA_REDIRECT_URIS: 'http://localhost/callback,http://127.0.0.1/callback', TOKEN_SIGNING_KEY: key, PUBLIC_URL: `http://localhost:${port}` }, { port });
    }
  });
});

describe('loopback callbacks from EXTRA_REDIRECT_URIS', () => {
  it('accepts any port on loopback and lists it in the page CSP', async () => {
    const redirect = 'http://127.0.0.1:53682/callback';
    const { client, tokens } = await t.signIn({ redirect });
    expect(client.redirect_uris).toEqual([redirect]);
    expect(tokens.access_token).toEqual(expect.any(String));
    const { page } = await t.authorize(client.client_id, pkce().challenge, { redirect_uri: redirect });
    expect(page.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://chatgpt.com http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'"
    );
    expect((await t.register('http://localhost:9999/callback')).status).toBe(201);
    expect((await t.register('http://127.0.0.1:1/other')).status).toBe(400);
  });
});

describe('token endpoint', () => {
  it('rejects garbage codes and refresh tokens', async () => {
    const { body: client } = await t.register();
    const code = await t.tokenRequest({ grant_type: 'authorization_code', code: 'garbage', code_verifier: pkce().verifier, client_id: client.client_id });
    expect(code.body).toEqual({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' });
    const rt = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: 'garbage', client_id: client.client_id });
    expect(rt.body).toEqual({ error: 'invalid_grant', error_description: 'Invalid or expired refresh token' });
  });

  it('does not accept one kind of token as another', async () => {
    const { client, tokens, secret } = await t.signIn();
    const asRefresh = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.access_token, client_id: client.client_id, ...secret });
    expect(asRefresh.body.error).toBe('invalid_grant');
    const asCode = await t.tokenRequest({ grant_type: 'authorization_code', code: tokens.refresh_token, code_verifier: pkce().verifier, client_id: client.client_id });
    expect(asCode.body.error_description).toBe('Invalid or expired authorization code');
    expect((await t.mcpPost(tokens.refresh_token)).status).toBe(401);
  });

  it('rejects an expired code', async () => {
    const { body: client } = await t.register();
    const { code, verifier } = await freshCode(client.client_id);
    later(6 * 60_000);
    const res = await t.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id });
    expect(res.body.error_description).toBe('Invalid or expired authorization code');
  });

  it('accepts a code just before it expires', async () => {
    const { body: client } = await t.register();
    const { code, verifier } = await freshCode(client.client_id);
    later(4 * 60_000);
    const res = await t.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id });
    expect(res.status).toBe(200);
  });

  it('rejects a code presented by another client', async () => {
    const { body: a } = await t.register();
    const { body: b } = await t.register();
    const { code, verifier } = await freshCode(a.client_id);
    const res = await t.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: b.client_id });
    expect(res.body).toEqual({ error: 'invalid_grant', error_description: 'Code was issued to another client' });
    // The exchange checks again on its own.
    const bClient = (await t.provider.clientsStore.getClient(b.client_id))!;
    await expect(t.provider.exchangeAuthorizationCode(bClient, code)).rejects.toThrow('Code was issued to another client');
  });

  it('rejects a redirect_uri that differs from the one in the code', async () => {
    const { body: client } = await t.register();
    const { code, verifier } = await freshCode(client.client_id);
    const res = await t.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: 'https://claude.ai/elsewhere' });
    expect(res.body).toEqual({ error: 'invalid_grant', error_description: 'redirect_uri does not match' });
  });

  it('rejects a resource mismatch on code and refresh grants, and accepts a trailing slash', async () => {
    const { body: client } = await t.register();
    const { code, verifier } = await freshCode(client.client_id);
    const bad = await t.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, resource: 'https://other.example/mcp' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_target', error_description: `This server only issues tokens for ${t.base}/mcp` });
    // The refused attempt did not use up the code.
    const good = await t.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, resource: `${t.base}/mcp/` });
    expect(good.status).toBe(200);
    const rt = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: good.body.refresh_token, client_id: client.client_id, resource: 'https://other.example/mcp' });
    expect(rt.body.error).toBe('invalid_target');
    const ok = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: good.body.refresh_token, client_id: client.client_id, resource: `${t.base}/mcp` });
    expect(ok.status).toBe(200);
  });

  it('issues tokens with the configured lifetimes', async () => {
    const { tokens } = await t.signIn();
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: SCOPE });
    const info = await t.provider.verifyAccessToken(tokens.access_token);
    expect(info).toMatchObject({ clientId: expect.stringMatching(/^mcpc\./), scopes: [SCOPE], resource: new URL(`${t.base}/mcp`) });
    expect(info.expiresAt! - Math.floor(Date.now() / 1000)).toBeGreaterThan(3590);
    expect(info.expiresAt! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(3600);
  });

  it('expires access tokens after an hour and refresh tokens after 30 days', async () => {
    const { client, tokens } = await t.signIn();
    later(HOUR + 60_000);
    const res = await t.mcpPost(tokens.access_token);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('invalid_token');
    const refreshed = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(refreshed.status).toBe(200);
    vi.setSystemTime(Date.now() + 31 * 24 * HOUR);
    const stale = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: client.client_id });
    expect(stale.body.error_description).toBe('Invalid or expired refresh token');
  });
});

describe('confidential clients (client_secret_post)', () => {
  it('signs in with the derived secret and is refused without it', async () => {
    const { client, tokens, secret } = await t.signIn({ method: 'client_secret_post' });
    expect(secret.client_secret).toEqual(expect.any(String));
    expect(tokens.access_token).toEqual(expect.any(String));
    const refreshed = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id, ...secret });
    expect(refreshed.status).toBe(200);
    const noSecret = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: client.client_id });
    expect(noSecret.body.error).toBe('invalid_client');
    const wrong = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: client.client_id, client_secret: 'nope' });
    expect(wrong.body.error).toBe('invalid_client');
    const stored = await t.provider.clientsStore.getClient(client.client_id);
    expect(stored).toMatchObject({ client_secret: secret.client_secret, client_secret_expires_at: 0, token_endpoint_auth_method: 'client_secret_post' });
  });
});

describe('revocation', () => {
  it('revokes a refresh token', async () => {
    const { client, tokens } = await t.signIn();
    const res = await t.form('/revoke', { token: tokens.refresh_token, client_id: client.client_id });
    expect(res.status).toBe(200);
    const after = await t.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(after.body.error_description).toBe('Refresh token was already used or revoked');
    // The access token from the same sign-in still works until it expires.
    expect((await t.mcpPost(tokens.access_token)).status).toBe(200);
  });

  it('revokes an access token', async () => {
    const { client, tokens } = await t.signIn();
    expect((await t.mcpPost(tokens.access_token)).status).toBe(200);
    expect((await t.form('/revoke', { token: tokens.access_token, client_id: client.client_id })).status).toBe(200);
    const res = await t.mcpPost(tokens.access_token);
    expect(res.status).toBe(401);
    await expect(t.provider.verifyAccessToken(tokens.access_token)).rejects.toThrow('Access token was revoked');
  });

  it('accepts and ignores a token it does not know', async () => {
    const { body: client } = await t.register();
    expect((await t.form('/revoke', { token: 'garbage', client_id: client.client_id })).status).toBe(200);
  });
});

describe('provider checks that HTTP cannot reach', () => {
  const settings = {
    publicUrl: 'https://mail.example.dev',
    resourceUrl: 'https://mail.example.dev/mcp',
    ownerPassword: 'p'.repeat(20),
    tokenSigningKey: randomBytes(32).toString('hex'),
    allowedRedirectUris: [CLAUDE_CALLBACK],
    accessTokenTtlSeconds: 60,
    refreshTokenTtlSeconds: 120
  };

  it('refuses an access token minted for another resource by the same issuer', async () => {
    const a = new OwnerOAuthProvider(settings);
    const b = new OwnerOAuthProvider({ ...settings, resourceUrl: 'https://mail.example.dev/other' });
    const client = (await a.clientsStore.registerClient!({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'none' })) as OAuthClientInformationFull;
    const { challenge } = pkce();
    let location = '';
    const res = { redirect: (_s: number, url: string) => (location = url), set: () => res, status: () => res, send: () => res, type: () => res } as never;
    const html: string[] = [];
    const page = { status: () => page, set: () => page, send: (h: string) => html.push(h) } as never;
    await a.authorize(client, { redirectUri: CLAUDE_CALLBACK, codeChallenge: challenge, scopes: [] }, page);
    const req = /name="req" value="([^"]+)"/.exec(html[0])![1].replace(/&amp;/g, '&');
    await a.handleConsent({ ip: '10.0.0.1', body: { req, password: settings.ownerPassword } } as never, res);
    const code = new URL(location).searchParams.get('code')!;
    const tokens = await a.exchangeAuthorizationCode(client, code);
    expect(tokens.expires_in).toBe(60);
    await expect(b.verifyAccessToken(tokens.access_token)).rejects.toThrow('Token was not issued for this server');
    await expect(a.verifyAccessToken(tokens.access_token)).resolves.toMatchObject({ scopes: [SCOPE] });
  });

  it('reports a missing address as "unknown" to the guessing limit', async () => {
    const p = new OwnerOAuthProvider(settings);
    const client = (await p.clientsStore.registerClient!({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'none' })) as OAuthClientInformationFull;
    const html: string[] = [];
    let status = 0;
    const res = { status: (s: number) => ((status = s), res), set: () => res, send: (h: string) => html.push(h) } as never;
    await p.authorize(client, { redirectUri: CLAUDE_CALLBACK, codeChallenge: 'x', scopes: [] }, res);
    const req = /name="req" value="([^"]+)"/.exec(html[0])![1].replace(/&amp;/g, '&');
    for (let i = 0; i < 5; i++) await p.handleConsent({ body: { req, password: 'wrong' } } as never, res);
    expect(status).toBe(401);
    await p.handleConsent({ body: { req, password: 'wrong' } } as never, res);
    expect(status).toBe(429);
    // A different address is not blocked.
    await p.handleConsent({ ip: '10.9.9.9', body: { req, password: 42 } } as never, res);
    expect(status).toBe(401);
  });
});

describe('passphrase guessing limits', () => {
  it('lets an address try again after 15 minutes', async () => {
    const s = await startTestServer();
    try {
      const { body: client } = await s.register();
      const ip = { 'x-forwarded-for': '203.0.113.7' };
      const attempt = async (password: string) => {
        const { req } = await s.authorize(client.client_id, pkce().challenge);
        return (await s.consent(req!, password, ip)).status;
      };
      for (let i = 0; i < 5; i++) expect(await attempt(`wrong-${i}`)).toBe(401);
      expect(await attempt(OWNER_PASSWORD)).toBe(429);
      later(14 * 60_000);
      expect(await attempt(OWNER_PASSWORD)).toBe(429);
      vi.setSystemTime(Date.now() + 2 * 60_000);
      expect(await attempt(OWNER_PASSWORD)).toBe(302);
    } finally {
      await s.close();
    }
  });

  it('stops all addresses after 30 wrong passphrases in an hour', async () => {
    const s = await startTestServer();
    try {
      const { body: client } = await s.register();
      const attempt = async (password: string, n: number) => {
        const { req } = await s.authorize(client.client_id, pkce().challenge);
        return (await s.consent(req!, password, { 'x-forwarded-for': `198.51.100.${n}` })).status;
      };
      for (let i = 0; i < 30; i++) expect(await attempt('wrong-passphrase', Math.floor(i / 4))).toBe(401);
      const blocked = await attempt(OWNER_PASSWORD, 200);
      expect(blocked).toBe(429);
      later(61 * 60_000);
      expect(await attempt(OWNER_PASSWORD, 201)).toBe(302);
    } finally {
      await s.close();
    }
  });

  it('shows the lockout message on the page', async () => {
    const s = await startTestServer();
    try {
      const { body: client } = await s.register();
      const { req } = await s.authorize(client.client_id, pkce().challenge);
      for (let i = 0; i < 5; i++) await s.consent(req!, 'wrong', { 'x-forwarded-for': '192.0.2.1' });
      const res = await s.consent(req!, OWNER_PASSWORD, { 'x-forwarded-for': '192.0.2.1' });
      expect(res.status).toBe(429);
      const html = await res.text();
      expect(html).toContain('<p class="err">Too many wrong passphrases. Wait 15 minutes and try again.</p>');
      const wrong = await s.consent(req!, 'wrong', { 'x-forwarded-for': '192.0.2.2' });
      expect(await wrong.text()).toContain('<p class="err">That passphrase is wrong.</p>');
    } finally {
      await s.close();
    }
  });
});
