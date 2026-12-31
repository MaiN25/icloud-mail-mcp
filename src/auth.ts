import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const SCOPE = 'mail:read';

export interface AuthSettings {
  publicUrl: string;
  resourceUrl: string;
  ownerPassword: string;
  tokenSigningKey: string;
  allowedRedirectUris: string[];
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

/** Remembers single-use ids (authorization codes, rotated refresh tokens) until they expire. */
class UsedIds {
  private ids = new Map<string, number>();
  /** Returns false if the id was already used. */
  use(id: string, expiresAtSec: number): boolean {
    this.sweep();
    if (this.ids.has(id)) return false;
    this.ids.set(id, expiresAtSec);
    return true;
  }
  has(id: string): boolean {
    return this.ids.has(id);
  }
  private sweep() {
    const now = Date.now() / 1000;
    for (const [id, exp] of this.ids) if (exp < now) this.ids.delete(id);
  }
}

/** Slows down password guessing on the sign-in page: per address and overall. */
class FailureLimiter {
  private perIp = new Map<string, number[]>();
  private global: number[] = [];
  constructor(
    private perIpMax = 5,
    private perIpWindowMs = 15 * 60_000,
    private globalMax = 30,
    private globalWindowMs = 60 * 60_000
  ) {}
  blocked(ip: string): boolean {
    const now = Date.now();
    this.global = this.global.filter(t => now - t < this.globalWindowMs);
    const mine = (this.perIp.get(ip) ?? []).filter(t => now - t < this.perIpWindowMs);
    this.perIp.set(ip, mine);
    return mine.length >= this.perIpMax || this.global.length >= this.globalMax;
  }
  fail(ip: string) {
    const now = Date.now();
    this.global.push(now);
    this.perIp.set(ip, [...(this.perIp.get(ip) ?? []), now]);
  }
}

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

interface ClientPayload {
  /** random, so two registrations never share an id */
  id: string;
  r: string[];
  m: string;
  n?: string;
  t: number;
}

/**
 * A single-user OAuth 2.1 authorization server.
 *
 * Nothing is stored on disk: registered client ids, authorization codes and tokens are all
 * signed with TOKEN_SIGNING_KEY, so the server can restart or run on a free host without a
 * database. Rotating TOKEN_SIGNING_KEY signs every client out at once.
 */
export class OwnerOAuthProvider implements OAuthServerProvider {
  private key: Uint8Array;
  private usedCodes = new UsedIds();
  private revoked = new UsedIds();
  private limiter = new FailureLimiter();

  constructor(private s: AuthSettings) {
    this.key = new TextEncoder().encode(s.tokenSigningKey);
  }

  // ----- client registration (RFC 7591), stateless -----

  private hmac(data: string): string {
    return createHmac('sha256', this.s.tokenSigningKey).update(data).digest('base64url');
  }

  private redirectAllowed(uri: string): boolean {
    return this.s.allowedRedirectUris.some(allowed => redirectUriMatches(uri, allowed));
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      registerClient: (client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>) => {
        const uris = client.redirect_uris.map(String);
        if (uris.length === 0 || uris.length > 5 || !uris.every(u => this.redirectAllowed(u))) {
          throw new InvalidClientMetadataError(
            'redirect_uris must be Claude’s callback (https://claude.ai/api/mcp/auth_callback) or one listed in EXTRA_REDIRECT_URIS'
          );
        }
        const method = client.token_endpoint_auth_method ?? 'client_secret_post';
        if (method !== 'none' && method !== 'client_secret_post') {
          throw new InvalidClientMetadataError('token_endpoint_auth_method must be "none" or "client_secret_post"');
        }
        const payload: ClientPayload = {
          id: randomBytes(9).toString('base64url'),
          r: uris,
          m: method,
          n: client.client_name?.slice(0, 80),
          t: Math.floor(Date.now() / 1000)
        };
        const body = b64url(JSON.stringify(payload));
        const clientId = `mcpc.${body}.${this.hmac(`client:${body}`)}`;
        const full: OAuthClientInformationFull = {
          ...client,
          redirect_uris: uris,
          token_endpoint_auth_method: method,
          client_id: clientId,
          client_id_issued_at: payload.t
        };
        if (method === 'none') {
          delete full.client_secret;
          delete full.client_secret_expires_at;
        } else {
          full.client_secret = this.hmac(`secret:${clientId}`);
          full.client_secret_expires_at = 0;
        }
        return full;
      },
      getClient: (clientId: string) => {
        const parts = clientId.split('.');
        if (parts.length !== 3 || parts[0] !== 'mcpc') return undefined;
        const [, body, sig] = parts;
        const expected = this.hmac(`client:${body}`);
        if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return undefined;
        let payload: ClientPayload;
        try {
          payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        } catch {
          return undefined;
        }
        // Re-check against today's allowlist, so removing a URI from EXTRA_REDIRECT_URIS cuts that client off.
        const uris = payload.r.filter(u => this.redirectAllowed(u));
        if (uris.length === 0) return undefined;
        const client: OAuthClientInformationFull = {
          client_id: clientId,
          client_id_issued_at: payload.t,
          redirect_uris: uris,
          token_endpoint_auth_method: payload.m,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          client_name: payload.n
        };
        if (payload.m !== 'none') {
          client.client_secret = this.hmac(`secret:${clientId}`);
          client.client_secret_expires_at = 0;
        }
        return client;
      }
    };
  }

  // ----- signed blobs -----

  private async sign(typ: string, claims: JWTPayload, ttlSeconds: number): Promise<string> {
    return new SignJWT({ ...claims, typ })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(this.s.publicUrl)
      .setIssuedAt()
      .setJti(randomUUID())
      .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
      .sign(this.key);
  }

  private async open(typ: string, token: string): Promise<JWTPayload & Record<string, unknown>> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: this.s.publicUrl, algorithms: ['HS256'] });
      if (payload.typ !== typ) throw new Error('wrong type');
      return payload as JWTPayload & Record<string, unknown>;
    } catch {
      if (typ === 'at') throw new InvalidTokenError('Invalid or expired access token');
      throw new InvalidGrantError(`Invalid or expired ${typ === 'code' ? 'authorization code' : typ === 'rt' ? 'refresh token' : 'request'}`);
    }
  }

  private checkResource(resource?: URL) {
    if (resource && resource.href.replace(/\/$/, '') !== this.s.resourceUrl.replace(/\/$/, '')) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.s.resourceUrl}`);
    }
  }

  // ----- authorization: the owner types OWNER_PASSWORD on a consent page -----

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const redirect = new URL(params.redirectUri);
    if (params.resource && params.resource.href.replace(/\/$/, '') !== this.s.resourceUrl.replace(/\/$/, '')) {
      redirect.searchParams.set('error', 'invalid_target');
      redirect.searchParams.set('error_description', `This server only serves ${this.s.resourceUrl}`);
      if (params.state) redirect.searchParams.set('state', params.state);
      res.redirect(302, redirect.href);
      return;
    }
    const req = await this.sign(
      'req',
      { cid: client.client_id, ru: params.redirectUri, cc: params.codeChallenge, st: params.state ?? null },
      10 * 60
    );
    this.renderConsent(res, { clientName: client.client_name, redirectUri: params.redirectUri, req });
  }

  private formActionSources(): string {
    const origins = new Set<string>(["'self'"]);
    for (const uri of this.s.allowedRedirectUris) {
      const u = new URL(uri);
      origins.add(LOOPBACK.has(u.hostname) ? `${u.protocol}//${u.hostname}:*` : u.origin);
    }
    return [...origins].join(' ');
  }

  private renderConsent(res: Response, opts: { clientName?: string; redirectUri: string; req: string; error?: string; status?: number }) {
    const host = new URL(opts.redirectUri).host;
    const name = opts.clientName ? escapeHtml(opts.clientName) : 'An app';
    res
      .status(opts.status ?? 200)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${this.formActionSources()}; frame-ancestors 'none'; base-uri 'none'`
      })
      .send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access to your iCloud Mail</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.45;color:#1d1d1f}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin-top:.4rem;border-radius:8px;border:1px solid #bbb}
button{background:#0071e3;color:#fff;border:0;margin-top:1rem;cursor:pointer}
.err{color:#b00020}.host{font-weight:600}small{color:#555}
</style></head><body>
<h1>Allow read-only access?</h1>
<p>${name} wants to <strong>read</strong> your iCloud Mail through this server. It can list folders, search and read messages. It cannot send, delete or change anything.</p>
<p>After you allow it, you'll be sent back to <span class="host">${escapeHtml(host)}</span>. If that isn't where you started, close this page.</p>
${opts.error ? `<p class="err">${escapeHtml(opts.error)}</p>` : ''}
<form method="post" action="/oauth/consent">
<input type="hidden" name="req" value="${escapeHtml(opts.req)}">
<label for="pw">Owner passphrase for this server (not your Apple password)</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Allow</button>
</form>
<p><small>Only the person who deployed this server knows the passphrase.</small></p>
</body></html>`);
  }

  /** POST /oauth/consent */
  async handleConsent(req: Request, res: Response): Promise<void> {
    const ip = req.ip ?? 'unknown';
    const reqToken = typeof req.body?.req === 'string' ? req.body.req : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    let pending: Record<string, unknown>;
    try {
      pending = await this.open('req', reqToken);
    } catch {
      res.status(400).type('text/plain').send('This sign-in request has expired. Start connecting again from Claude.');
      return;
    }
    const client = await this.clientsStore.getClient(String(pending.cid));
    const redirectUri = String(pending.ru);
    if (!client || !client.redirect_uris.some(r => redirectUriMatches(redirectUri, String(r)))) {
      res.status(400).type('text/plain').send('Unknown client.');
      return;
    }
    if (this.limiter.blocked(ip)) {
      this.renderConsent(res, {
        clientName: client.client_name,
        redirectUri,
        req: reqToken,
        error: 'Too many wrong passphrases. Wait 15 minutes and try again.',
        status: 429
      });
      return;
    }
    if (!sameSecret(password, this.s.ownerPassword)) {
      this.limiter.fail(ip);
      this.renderConsent(res, { clientName: client.client_name, redirectUri, req: reqToken, error: 'That passphrase is wrong.', status: 401 });
      return;
    }
    const code = await this.sign('code', { cid: client.client_id, ru: redirectUri, cc: pending.cc }, 5 * 60);
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (pending.st) target.searchParams.set('state', String(pending.st));
    // RFC 9207: must equal the issuer in our metadata exactly (the SDK writes it with a trailing slash).
    target.searchParams.set('iss', new URL(this.s.publicUrl).href);
    res.set('Cache-Control', 'no-store').redirect(302, target.href);
  }

  // ----- token endpoint -----

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const code = await this.open('code', authorizationCode);
    if (code.cid !== client.client_id) throw new InvalidGrantError('Code was issued to another client');
    return String(code.cc);
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const code = await this.open('code', authorizationCode);
    if (code.cid !== client.client_id) throw new InvalidGrantError('Code was issued to another client');
    if (redirectUri !== undefined && redirectUri !== code.ru) throw new InvalidGrantError('redirect_uri does not match');
    this.checkResource(resource);
    if (!this.usedCodes.use(String(code.jti), Number(code.exp))) throw new InvalidGrantError('Authorization code was already used');
    return this.issueTokens(client.client_id);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const rt = await this.open('rt', refreshToken);
    if (rt.cid !== client.client_id) throw new InvalidGrantError('Refresh token was issued to another client');
    this.checkResource(resource);
    // Rotation: each refresh token works once.
    if (!this.revoked.use(String(rt.jti), Number(rt.exp))) throw new InvalidGrantError('Refresh token was already used or revoked');
    return this.issueTokens(client.client_id);
  }

  private async issueTokens(clientId: string): Promise<OAuthTokens> {
    const access = await this.sign('at', { cid: clientId, aud: this.s.resourceUrl, scope: SCOPE, sub: 'owner' }, this.s.accessTokenTtlSeconds);
    const refresh = await this.sign('rt', { cid: clientId }, this.s.refreshTokenTtlSeconds);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: this.s.accessTokenTtlSeconds,
      refresh_token: refresh,
      scope: SCOPE
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const at = await this.open('at', token);
    if (this.revoked.has(String(at.jti))) throw new InvalidTokenError('Access token was revoked');
    if (at.aud !== this.s.resourceUrl) throw new InvalidTokenError('Token was not issued for this server');
    return {
      token,
      clientId: String(at.cid),
      scopes: String(at.scope ?? '').split(' ').filter(Boolean),
      expiresAt: Number(at.exp),
      resource: new URL(this.s.resourceUrl)
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    for (const typ of ['rt', 'at']) {
      try {
        const p = await this.open(typ, request.token);
        this.revoked.use(String(p.jti), Number(p.exp));
        return;
      } catch {
        /* not this type, or already invalid */
      }
    }
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
