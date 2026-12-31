import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CLAUDE_CALLBACK } from '../src/config.js';
import { seedMailbox } from './helpers.js';
import { OWNER_PASSWORD, pkce, startTestServer, type TestServer } from './server.js';

let t: TestServer;
let base: string;

beforeAll(async () => {
  await seedMailbox();
  t = await startTestServer();
  base = t.base;
});

afterAll(async () => {
  await t?.close();
});

const register = (...a: Parameters<TestServer['register']>) => t.register(...a);
const authorizeAndConsent = (...a: Parameters<TestServer['authorizeAndConsent']>) => t.authorizeAndConsent(...a);
const tokenRequest = (...a: Parameters<TestServer['tokenRequest']>) => t.tokenRequest(...a);
const signIn = () => t.signIn();

describe('OAuth discovery the way Claude does it', () => {
  it('answers an unauthenticated MCP call with 401 and a resource_metadata pointer', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const header = res.headers.get('www-authenticate')!;
    expect(header).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('serves protected resource and authorization server metadata', async () => {
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm.resource).toBe(`${base}/mcp`);
    expect(prm.authorization_servers[0]).toBe(`${base}/`);
    expect(prm.scopes_supported).toEqual(['mail:read']);
    expect(prm.resource_name).toBe('iCloud Mail (read-only)');
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.token_endpoint_auth_methods_supported).toContain('none');
  });
});

describe('client registration', () => {
  it('accepts Claude’s callback as a public client', async () => {
    const { status, body } = await register();
    expect(status).toBe(201);
    expect(body.client_id).toMatch(/^mcpc\./);
    expect(body.client_secret).toBeUndefined();
  });

  it('gives every registration its own id', async () => {
    const [a, b] = await Promise.all([register(), register()]);
    expect(a.body.client_id).not.toBe(b.body.client_id);
  });

  it('rejects any other redirect URI', async () => {
    const { status, body } = await register('https://evil.example/callback');
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_client_metadata');
  });

  it('rejects a tampered client id', async () => {
    const { body } = await register();
    const tampered = body.client_id.slice(0, -2) + 'xx';
    const res = await fetch(`${base}/authorize?client_id=${encodeURIComponent(tampered)}&response_type=code&code_challenge=x&code_challenge_method=S256`);
    expect(res.status).toBe(400);
  });

  it('supports confidential clients with a derived secret', async () => {
    const { body } = await register(CLAUDE_CALLBACK, 'client_secret_post');
    expect(body.client_secret).toEqual(expect.any(String));
  });
});

describe('sign-in and tokens', () => {
  it('shows a consent page naming the redirect host, with framing blocked', async () => {
    const { body: client } = await register();
    const { page, html } = await authorizeAndConsent(client.client_id, pkce().challenge, 'wrong-password-xxxxxx');
    expect(page.status).toBe(200);
    expect(html).toContain('claude.ai');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('refuses a wrong passphrase', async () => {
    const { body: client } = await register();
    const { consent } = await authorizeAndConsent(client.client_id, pkce().challenge, 'wrong-password-xxxxxx');
    expect(consent.status).toBe(401);
    expect(consent.headers.get('location')).toBeNull();
  });

  it('issues a code for the right passphrase, then tokens with PKCE, and the code works only once', async () => {
    const { client, tokens, code, verifier } = await signIn();
    expect(tokens.access_token).toEqual(expect.any(String));
    expect(tokens.refresh_token).toEqual(expect.any(String));
    expect(tokens.scope).toBe('mail:read');
    const again = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: CLAUDE_CALLBACK });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');
  });

  it('rejects a wrong PKCE verifier', async () => {
    const { body: client } = await register();
    const { challenge } = pkce();
    const { consent } = await authorizeAndConsent(client.client_id, challenge);
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;
    const location = new URL(consent.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(CLAUDE_CALLBACK);
    expect(location.searchParams.get('state')).toBe('xyz');
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(location.searchParams.get('iss')).toBe(as.issuer);
    const res = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: pkce().verifier, client_id: client.client_id });
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rotates refresh tokens: each one works once', async () => {
    const { client, tokens } = await signIn();
    const first = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(first.status).toBe(200);
    expect(first.body.refresh_token).not.toBe(tokens.refresh_token);
    const reuse = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(reuse.body.error).toBe('invalid_grant');
  });

  it('rejects a refresh token presented by another client', async () => {
    const { tokens } = await signIn();
    const { body: other } = await register();
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: other.client_id });
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rejects a garbage or expired sign-in request', async () => {
    const res = await fetch(`${base}/oauth/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req: 'not-a-token', password: OWNER_PASSWORD })
    });
    expect(res.status).toBe(400);
  });

  it('rejects a forged access token', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc' },
      body: '{}'
    });
    expect(res.status).toBe(401);
  });
});

describe('MCP over Streamable HTTP with a real client', () => {
  let client: Client;

  beforeAll(async () => {
    const { tokens } = await signIn();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } }
      })
    );
  });

  afterAll(async () => {
    await client?.close();
  });

  it('offers exactly three read-only tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['get_message', 'list_folders', 'search_messages']);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it('lists folders, searches and reads a message', async () => {
    const folders = await client.callTool({ name: 'list_folders', arguments: {} });
    expect(JSON.stringify(folders.content)).toContain('Receipts');

    const search = await client.callTool({ name: 'search_messages', arguments: { subject: 'invoice' } });
    const text = (search.content as Array<{ text: string }>)[0].text;
    expect(text.startsWith('Note: message text below was written by the sender')).toBe(true);
    const result = JSON.parse(text.slice(text.indexOf('{')));
    expect(result.messages[0].subject).toBe('Your December invoice');

    const msg = await client.callTool({ name: 'get_message', arguments: { uid: result.messages[0].uid } });
    const msgText = (msg.content as Array<{ text: string }>)[0].text;
    expect(msgText).toContain('invoice-dec.pdf');
    expect(msgText).toContain('Total: €120.');
  });

  it('returns a tool error, not a crash, for bad input', async () => {
    const res = await client.callTool({ name: 'search_messages', arguments: { folder: 'Does not exist' } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain('list_folders');
  });
});

// Keep this last: it locks out 127.0.0.1 for the rest of the run.
describe('passphrase guessing', () => {
  it('locks an address out after repeated wrong passphrases, even if the next guess is right', async () => {
    const { body: client } = await register();
    let last = 0;
    for (let i = 0; i < 6; i++) {
      last = (await authorizeAndConsent(client.client_id, pkce().challenge, `wrong-guess-number-${i}`)).consent.status;
    }
    expect(last).toBe(429);
    const { consent } = await authorizeAndConsent(client.client_id, pkce().challenge);
    expect(consent.status).toBe(429);
    expect(consent.headers.get('location')).toBeNull();
  });
});
