import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { CLAUDE_CALLBACK, loadConfig } from '../src/config.js';
import { imapSettings } from './helpers.js';

export const OWNER_PASSWORD = 'correct-horse-battery-staple-42';

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise(r => s.close(r));
  return port;
}

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

export type TestServer = Awaited<ReturnType<typeof startTestServer>>;

/** Starts the real app on a free localhost port, with OAuth helpers that act the way Claude does. */
export async function startTestServer(env: Record<string, string> = {}, opts: { port?: number } = {}) {
  const port = opts.port ?? (await freePort());
  const base = `http://localhost:${port}`;
  const config = loadConfig({
    PUBLIC_URL: base,
    OWNER_PASSWORD,
    TOKEN_SIGNING_KEY: randomBytes(48).toString('base64'),
    ICLOUD_USERNAME: imapSettings.user,
    ICLOUD_APP_PASSWORD: imapSettings.pass,
    IMAP_HOST: imapSettings.host,
    IMAP_PORT: String(imapSettings.port),
    IMAP_SECURE: 'false',
    ...env
  });
  const { app, provider } = createApp(config);
  const server: Server = app.listen(port, '127.0.0.1');
  await new Promise(r => server.once('listening', r));

  async function register(redirect = CLAUDE_CALLBACK, method = 'none') {
    const res = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'] })
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  async function authorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: 'mail:read',
      resource: `${base}/mcp`,
      ...extra
    });
    const page = await fetch(`${base}/authorize?${params}`, { redirect: 'manual' });
    const html = await page.text();
    const req = /name="req" value="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, '&');
    return { page, html, req };
  }

  async function consent(req: string, password = OWNER_PASSWORD, headers: Record<string, string> = {}) {
    return fetch(`${base}/oauth/consent`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams({ req, password })
    });
  }

  async function authorizeAndConsent(clientId: string, challenge: string, password = OWNER_PASSWORD, extra: Record<string, string> = {}) {
    const { page, html, req } = await authorize(clientId, challenge, extra);
    return { page, html, consent: await consent(req!, password) };
  }

  async function form(path: string, body: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(body)
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  const tokenRequest = (body: Record<string, string>) => form('/token', body);

  async function signIn(opts: { method?: string; redirect?: string } = {}) {
    const { body: client } = await register(opts.redirect ?? CLAUDE_CALLBACK, opts.method ?? 'none');
    const { verifier, challenge } = pkce();
    const { consent: res } = await authorizeAndConsent(client.client_id, challenge, OWNER_PASSWORD, opts.redirect ? { redirect_uri: opts.redirect } : {});
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
    const secret: Record<string, string> = client.client_secret ? { client_secret: client.client_secret } : {};
    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: opts.redirect ?? CLAUDE_CALLBACK,
      resource: `${base}/mcp`,
      ...secret
    });
    return { client, tokens: tokens.body, code, verifier, secret };
  }

  async function mcpPost(token: string, body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) {
    return fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify(body)
    });
  }

  const close = () => {
    server.closeAllConnections();
    return new Promise(r => server.close(r));
  };

  return { base, port, config, provider, register, authorize, consent, authorizeAndConsent, form, tokenRequest, signIn, mcpPost, close };
}
