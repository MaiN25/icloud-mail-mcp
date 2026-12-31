import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImapFlow } from 'imapflow';
import { start } from '../src/index.js';

const env = {
  PUBLIC_URL: 'http://localhost:8080',
  OWNER_PASSWORD: 'o'.repeat(20),
  TOKEN_SIGNING_KEY: 'k'.repeat(40),
  ICLOUD_USERNAME: 'alex',
  ICLOUD_APP_PASSWORD: 'testpass',
  IMAP_HOST: '127.0.0.1',
  IMAP_PORT: '3143',
  IMAP_SECURE: 'false',
  PORT: '0'
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('start', () => {
  it('checks the write guard, then serves', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const server = await start(env);
    try {
      const { port } = server.address() as AddressInfo;
      expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({ ok: true });
      expect(log).toHaveBeenCalledWith('iCloud Mail MCP server listening on port 0; MCP endpoint http://localhost:8080/mcp');
    } finally {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  });

  it('refuses to serve if the write guard self-check fails', async () => {
    // Simulates a guard that no longer stops anything: every command "succeeds".
    vi.spyOn(ImapFlow.prototype as unknown as { exec(): Promise<unknown> }, 'exec').mockResolvedValue({});
    await expect(start(env)).rejects.toThrow('IMAP write guard self-check failed; refusing to start');
  });

  it('refuses bad settings before anything else', async () => {
    await expect(start({ ...env, OWNER_PASSWORD: 'short' })).rejects.toThrow(/16 characters/);
  });
});

/** Runs src/index.ts as the entry point, the way `npm run dev` does. */
function runEntry(extraEnv: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { env: { PATH: process.env.PATH, ...extraEnv } });
    let out = '';
    child.stdout.on('data', d => {
      out += d;
      if (out.includes('listening')) child.kill();
    });
    child.stderr.on('data', d => (out += d));
    child.on('exit', code => resolve({ code, out }));
  });
}

describe('entry point', () => {
  it('starts when run directly', async () => {
    const { out } = await runEntry(env);
    expect(out).toContain('iCloud Mail MCP server listening on port 0');
  });

  it('exits 1 with only the settings message on bad settings', async () => {
    const { code, out } = await runEntry({ ...env, TOKEN_SIGNING_KEY: 'short' });
    expect(code).toBe(1);
    expect(out.trim()).toBe('TOKEN_SIGNING_KEY must be at least 32 characters; generate one with `openssl rand -base64 48`');
  });
});
