import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ImapFlow } from 'imapflow';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { IMAP_QUEUE_TIMEOUT_MS } from '../src/app.js';
import { seedMailbox } from './helpers.js';
import { startTestServer, type TestServer } from './server.js';

let t: TestServer;
let token: string;

beforeAll(async () => {
  await seedMailbox();
  t = await startTestServer({ MCP_RATE_LIMIT_PER_MINUTE: '4', IMAP_MAX_CONNECTIONS: '2' });
  token = (await t.signIn()).tokens.access_token;
});

afterAll(async () => {
  await t?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('plain routes', () => {
  it('serves a short text page at / and a health check', async () => {
    const root = await fetch(`${t.base}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await root.text()).toBe('iCloud Mail MCP server. Add this server to Claude with the URL ending in /mcp.\n');
    expect(root.headers.get('x-powered-by')).toBeNull();
    const health = await fetch(`${t.base}/healthz`);
    expect(await health.json()).toEqual({ ok: true });
  });

  it('reads settings for the limits', () => {
    expect(t.config.rateLimitPerMinute).toBe(4);
    expect(t.config.imapMaxConnections).toBe(2);
    expect(IMAP_QUEUE_TIMEOUT_MS).toBe(30_000);
  });
});

describe('/mcp', () => {
  it('answers GET and DELETE with 405 once signed in, and 401 before', async () => {
    const { tokens } = await t.signIn();
    for (const method of ['GET', 'DELETE']) {
      const anon = await fetch(`${t.base}/mcp`, { method });
      expect(anon.status, method).toBe(401);
      const res = await fetch(`${t.base}/mcp`, { method, headers: { authorization: `Bearer ${tokens.access_token}` } });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expect(await res.json()).toEqual({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
    }
  });

  it('answers a JSON-RPC call', async () => {
    const res = await t.mcpPost(token, { jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(7);
    expect(body.result.serverInfo.name).toBe('icloud-mail');
  });

  it('turns an unexpected failure into a JSON-RPC 500 without details', async () => {
    const { tokens } = await t.signIn();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValue(new TypeError('secret internals'));
    const res = await t.mcpPost(tokens.access_token);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    expect(log.mock.calls).toEqual([['mcp request failed:', 'TypeError']]);
  });

  it('logs a non-Error failure by its type', async () => {
    const { tokens } = await t.signIn();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValue('a string');
    expect((await t.mcpPost(tokens.access_token)).status).toBe(500);
    expect(log.mock.calls).toEqual([['mcp request failed:', 'string']]);
  });

  it('does not send a second response if the transport already answered', async () => {
    const { tokens } = await t.signIn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementation(async (_req, res) => {
      res.writeHead(202).end();
      throw new Error('after the answer');
    });
    expect((await t.mcpPost(tokens.access_token)).status).toBe(202);
  });
});

describe('rate limit', () => {
  it('limits each OAuth client separately, with a JSON-RPC 429', async () => {
    const a = (await t.signIn()).tokens.access_token;
    const b = (await t.signIn()).tokens.access_token;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await t.mcpPost(a)).status);
    expect(statuses).toEqual([200, 200, 200, 200]);
    const limited = await t.mcpPost(a);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests. Wait a minute and try again.' }, id: null });
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(limited.headers.get('ratelimit')).toMatch(/limit=4, remaining=0/);
    expect(limited.headers.get('x-ratelimit-limit')).toBeNull();
    // GET counts too, and is limited the same way.
    expect((await fetch(`${t.base}/mcp`, { headers: { authorization: `Bearer ${a}` } })).status).toBe(429);
    expect((await fetch(`${t.base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${a}` } })).status).toBe(429);
    expect((await t.mcpPost(b)).status).toBe(200);
  });

  it('does not count requests without a valid token', async () => {
    const c = (await t.signIn()).tokens.access_token;
    for (let i = 0; i < 6; i++) expect((await t.mcpPost('garbage')).status).toBe(401);
    expect((await t.mcpPost(c)).status).toBe(200);
  });

  it('resets after a minute', async () => {
    const d = (await t.signIn()).tokens.access_token;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 4; i++) await t.mcpPost(d);
      expect((await t.mcpPost(d)).status).toBe(429);
      vi.setSystemTime(Date.now() + 61_000);
      expect((await t.mcpPost(d)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('IMAP connection cap', () => {
  it('queues a burst over the cap instead of failing it', async () => {
    const e = (await t.signIn()).tokens.access_token;
    let open = 0;
    let peak = 0;
    const connect = ImapFlow.prototype.connect;
    const logout = ImapFlow.prototype.logout;
    vi.spyOn(ImapFlow.prototype, 'connect').mockImplementation(async function (this: ImapFlow) {
      open++;
      peak = Math.max(peak, open);
      await new Promise(r => setTimeout(r, 100));
      return connect.call(this);
    });
    vi.spyOn(ImapFlow.prototype, 'logout').mockImplementation(async function (this: ImapFlow) {
      open--;
      return logout.call(this);
    });
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_folders', arguments: {} } };
    const [x, y, z] = await Promise.all([t.mcpPost(e, call), t.mcpPost(e, call), t.mcpPost(e, call)]);
    for (const res of [x, y, z]) {
      const body = await res.json();
      expect(body.result.isError).toBeUndefined();
      expect(body.result.content[0].text).toContain('Receipts');
    }
    expect(peak).toBe(2);
  });
});
