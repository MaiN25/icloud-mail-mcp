/**
 * All settings come from environment variables, so no secret is ever stored in code.
 */
export interface Config {
  /** Public HTTPS base URL of this server, e.g. https://my-mail.fly.dev (no trailing slash). */
  publicUrl: string;
  port: number;
  imap: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
  };
  /** Passphrase the owner types on the sign-in page. This is NOT the Apple password. */
  ownerPassword: string;
  /** Secret used to sign OAuth codes and tokens. Changing it signs every client out. */
  tokenSigningKey: string;
  /** Redirect URIs a client may register. Claude's and ChatGPT's hosted callbacks are always allowed. */
  allowedRedirectUris: string[];
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  /** Requests per minute to /mcp, per OAuth client. */
  rateLimitPerMinute: number;
  /** Most IMAP connections open at once; further requests queue. */
  imapMaxConnections: number;
}

export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
export const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value.trim();
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number of 1 or more`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = required(env, 'PUBLIC_URL').replace(/\/+$/, '');
  const url = new URL(publicUrl);
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !isLocal) {
    throw new Error('PUBLIC_URL must use https:// (http is only allowed for localhost testing)');
  }

  const ownerPassword = required(env, 'OWNER_PASSWORD');
  if (ownerPassword.length < 16) {
    throw new Error('OWNER_PASSWORD must be at least 16 characters; generate one with `openssl rand -base64 24`');
  }
  const tokenSigningKey = required(env, 'TOKEN_SIGNING_KEY');
  if (tokenSigningKey.length < 32) {
    throw new Error('TOKEN_SIGNING_KEY must be at least 32 characters; generate one with `openssl rand -base64 48`');
  }

  const extra = (env.EXTRA_REDIRECT_URIS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  for (const uri of extra) {
    new URL(uri); // throws on a malformed value
  }

  const imapPort = Number(env.IMAP_PORT ?? 993);
  const imapHost = env.IMAP_HOST?.trim() || 'imap.mail.me.com';
  const imapSecure = (env.IMAP_SECURE ?? 'true').toLowerCase() !== 'false';
  if (!imapSecure && imapHost !== '127.0.0.1' && imapHost !== 'localhost') {
    throw new Error('IMAP_SECURE=false is only allowed for a local test server; iCloud always uses TLS');
  }
  return {
    publicUrl,
    port: Number(env.PORT ?? 8080),
    imap: {
      host: imapHost,
      port: imapPort,
      secure: imapSecure,
      user: required(env, 'ICLOUD_USERNAME'),
      pass: required(env, 'ICLOUD_APP_PASSWORD')
    },
    ownerPassword,
    tokenSigningKey,
    allowedRedirectUris: [CLAUDE_CALLBACK, CHATGPT_CALLBACK, ...extra],
    accessTokenTtlSeconds: Number(env.ACCESS_TOKEN_TTL_SECONDS ?? 3600),
    refreshTokenTtlSeconds: Number(env.REFRESH_TOKEN_TTL_SECONDS ?? 30 * 24 * 3600),
    rateLimitPerMinute: positiveInt(env, 'MCP_RATE_LIMIT_PER_MINUTE', 60),
    imapMaxConnections: positiveInt(env, 'IMAP_MAX_CONNECTIONS', 3)
  };
}
