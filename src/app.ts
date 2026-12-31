import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { OwnerOAuthProvider, SCOPE } from './auth.js';
import type { Config } from './config.js';
import { buildMcpServer } from './mcp.js';
import { Semaphore } from './semaphore.js';

/** How long a request waits for a free IMAP connection before it gets a tool error. */
export const IMAP_QUEUE_TIMEOUT_MS = 30_000;

export function createApp(config: Config): { app: Express; provider: OwnerOAuthProvider } {
  const resourceUrl = `${config.publicUrl}/mcp`;
  const provider = new OwnerOAuthProvider({
    publicUrl: config.publicUrl,
    resourceUrl,
    ownerPassword: config.ownerPassword,
    tokenSigningKey: config.tokenSigningKey,
    allowedRedirectUris: config.allowedRedirectUris,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.refreshTokenTtlSeconds
  });

  const app = express();
  app.disable('x-powered-by');
  // Hosts like Fly.io and Render put one proxy in front of the app; this makes req.ip the caller's address.
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));

  app.get('/', (_req, res) => {
    res.type('text/plain').send('iCloud Mail MCP server. Add this server to Claude with the URL ending in /mcp.\n');
  });
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(config.publicUrl),
      baseUrl: new URL(config.publicUrl),
      resourceServerUrl: new URL(resourceUrl),
      scopesSupported: [SCOPE],
      resourceName: 'iCloud Mail (read-only)'
    })
  );

  app.post('/oauth/consent', express.urlencoded({ extended: false, limit: '16kb' }), (req, res, next) => {
    provider.handleConsent(req, res).catch(next);
  });

  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(resourceUrl)),
    expectedResource: new URL(resourceUrl)
  });

  // After the bearer check, so the count is per signed-in OAuth client.
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: config.rateLimitPerMinute,
    keyGenerator: req => req.auth!.clientId,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests. Wait a minute and try again.' }, id: null });
    }
  });
  // One cap on IMAP connections for every request, so a burst queues instead of opening many iCloud sessions.
  const imap = { ...config.imap, limiter: new Semaphore(config.imapMaxConnections, IMAP_QUEUE_TIMEOUT_MS) };

  // Stateless Streamable HTTP: a fresh MCP server and transport for every request.
  app.post('/mcp', auth, limiter, express.json({ limit: '1mb' }), async (req, res) => {
    const server = buildMcpServer(imap);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('mcp request failed:', err instanceof Error ? err.name : typeof err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });
  const methodNotAllowed = (_req: express.Request, res: express.Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', auth, limiter, methodNotAllowed);
  app.delete('/mcp', auth, limiter, methodNotAllowed);

  return { app, provider };
}
