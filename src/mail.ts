import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import { htmlToText } from './htmlToText.js';
import { installWriteGuard, readOnlyFacade, type ReadOnlyClient } from './readOnlyImap.js';
import { QueueTimeout, type Semaphore } from './semaphore.js';

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  /** Shared cap on open IMAP connections; without one, connections are not limited. */
  limiter?: Semaphore;
}

/** Largest text part we will pull from the server, to bound memory use. */
const MAX_TEXT_PART_BYTES = 2_000_000;

export class MailError extends Error {}

export type ConnectFailure = 'auth' | 'timeout' | 'unreachable' | 'tls' | 'other';

const TIMEOUT_CODES = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT', 'ETIMEDOUT']);
const UNREACHABLE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EConnectionClosed', 'NoConnection']);
const TLS_CODE = /^(ERR_TLS|ERR_SSL|CERT_|STARTTLS)|SELF_SIGNED|UNABLE_TO_/;

/** Fixed messages: nothing from the server or the error object reaches the caller. */
const CONNECT_MESSAGES: Record<ConnectFailure, string> = {
  auth: 'iCloud refused the sign-in. Check ICLOUD_USERNAME and ICLOUD_APP_PASSWORD (it must be an app-specific password).',
  timeout: 'The mail server did not answer in time. Try again in a moment.',
  unreachable: 'Could not reach the mail server. Check IMAP_HOST and the network, then try again.',
  tls: 'Could not set up a secure connection to the mail server.',
  other: 'Could not connect to the mail server. Try again in a moment.'
};

/** An error's code if it looks like one (letters, digits, underscores), else "none". Safe to log. */
export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'none';
}

export function classifyConnectError(err: unknown): ConnectFailure {
  const e = (err ?? {}) as { authenticationFailed?: boolean; tlsFailed?: boolean };
  const code = errorCode(err);
  if (e.authenticationFailed) return 'auth';
  if (TIMEOUT_CODES.has(code)) return 'timeout';
  if (UNREACHABLE_CODES.has(code)) return 'unreachable';
  if (e.tlsFailed || TLS_CODE.test(code)) return 'tls';
  return 'other';
}

/**
 * Opens a fresh IMAP connection for one operation and always logs out afterwards.
 * The client carries the write guard (readOnlyImap.ts), and `fn` only gets the read-only facade,
 * so every mailbox is opened with EXAMINE and no command that changes the mailbox can be sent.
 */
export async function withClient<T>(settings: ImapSettings, fn: (client: ReadOnlyClient) => Promise<T>): Promise<T> {
  if (!settings.limiter) return connectAndRun(settings, fn);
  try {
    return await settings.limiter.run(() => connectAndRun(settings, fn));
  } catch (err) {
    if (err instanceof QueueTimeout) throw new MailError('Too many mail requests at once. Try again in a moment.');
    throw err;
  }
}

async function connectAndRun<T>(settings: ImapSettings, fn: (client: ReadOnlyClient) => Promise<T>): Promise<T> {
  const client = installWriteGuard(
    new ImapFlow({
      host: settings.host,
      port: settings.port,
      secure: settings.secure,
      // Plain IMAP is only allowed for a local test server (config.ts enforces that); never upgrade it there.
      doSTARTTLS: settings.secure ? undefined : false,
      auth: { user: settings.user, pass: settings.pass },
      logger: false,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      disableAutoIdle: true
    })
  );
  // Without a listener, a socket error would crash the process.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (err: unknown) {
    const category = classifyConnectError(err);
    console.error('imap connect failed:', category, errorCode(err));
    throw new MailError(CONNECT_MESSAGES[category]);
  }
  const ro = readOnlyFacade(client);
  try {
    return await fn(ro);
  } finally {
    try {
      await ro.logout();
    } catch {
      ro.close();
    }
  }
}

function formatAddress(a: MessageAddressObject): string {
  if (a.name && a.address) return `${a.name} <${a.address}>`;
  return a.address ?? a.name ?? '';
}

function formatAddresses(list?: MessageAddressObject[]): string[] {
  return (list ?? []).map(formatAddress).filter(Boolean);
}

function walk(node: MessageStructureObject | undefined, visit: (n: MessageStructureObject) => void): void {
  if (!node) return;
  visit(node);
  for (const child of node.childNodes ?? []) walk(child, visit);
}

function partFilename(n: MessageStructureObject): string | undefined {
  return n.dispositionParameters?.filename ?? n.parameters?.name;
}

export interface AttachmentInfo {
  filename: string;
  contentType: string;
  size?: number;
  part: string;
}

function isAttachment(n: MessageStructureObject): boolean {
  if (n.type.startsWith('multipart/')) return false;
  if ((n.disposition ?? '').toLowerCase() === 'attachment') return true;
  return Boolean(partFilename(n)) && !n.type.startsWith('text/');
}

export function attachmentsOf(structure: MessageStructureObject | undefined): AttachmentInfo[] {
  const found: AttachmentInfo[] = [];
  walk(structure, n => {
    if (isAttachment(n)) {
      found.push({
        filename: partFilename(n) ?? '(unnamed)',
        contentType: n.type,
        size: n.size,
        part: n.part ?? '1'
      });
    }
  });
  return found;
}

/** Picks the best readable body part: plain text first, then HTML. */
export function pickTextPart(structure: MessageStructureObject | undefined): { part: string; html: boolean } | undefined {
  let plain: string | undefined;
  let html: string | undefined;
  walk(structure, n => {
    if (isAttachment(n)) return;
    const part = n.part ?? '1';
    if (n.type === 'text/plain' && plain === undefined) plain = part;
    if (n.type === 'text/html' && html === undefined) html = part;
  });
  if (plain !== undefined) return { part: plain, html: false };
  if (html !== undefined) return { part: html, html: true };
  return undefined;
}

export interface FolderInfo {
  path: string;
  name: string;
  specialUse?: string;
  messages?: number;
  unread?: number;
}

export async function listFolders(settings: ImapSettings): Promise<FolderInfo[]> {
  return withClient(settings, async client => {
    const boxes = await client.list({ statusQuery: { messages: true, unseen: true } });
    return boxes
      .filter(b => !b.flags.has('\\Noselect') && !b.flags.has('\\NonExistent'))
      .map(b => ({
        path: b.path,
        name: b.name,
        specialUse: b.specialUse,
        messages: b.status?.messages,
        unread: b.status?.unseen
      }));
  });
}

export interface SearchParams {
  folder?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unreadOnly?: boolean;
  limit?: number;
}

export interface MessageSummary {
  uid: number;
  date?: string;
  from: string[];
  to: string[];
  subject: string;
  unread: boolean;
  flagged: boolean;
  size?: number;
  attachments: number;
}

function parseDay(value: string, field: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new MailError(`${field} must be a date like 2026-12-01`);
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new MailError(`${field} is not a valid date`);
  return d;
}

export function buildSearchQuery(p: SearchParams): SearchObject {
  const q: SearchObject = {};
  if (p.from) q.from = p.from;
  if (p.to) q.to = p.to;
  if (p.subject) q.subject = p.subject;
  if (p.text) q.text = p.text;
  if (p.since) q.since = parseDay(p.since, 'since');
  if (p.before) q.before = parseDay(p.before, 'before');
  if (p.unreadOnly) q.seen = false;
  if (Object.keys(q).length === 0) q.all = true;
  return q;
}

function toSummary(m: FetchMessageObject): MessageSummary {
  const date = m.envelope?.date ?? m.internalDate;
  return {
    uid: m.uid,
    date: date ? new Date(date).toISOString() : undefined,
    from: formatAddresses(m.envelope?.from),
    to: formatAddresses(m.envelope?.to),
    subject: m.envelope?.subject ?? '',
    unread: !m.flags?.has('\\Seen'),
    flagged: Boolean(m.flags?.has('\\Flagged')),
    size: m.size,
    attachments: attachmentsOf(m.bodyStructure).length
  };
}

export async function searchMessages(
  settings: ImapSettings,
  params: SearchParams
): Promise<{ folder: string; totalMatches: number; messages: MessageSummary[] }> {
  const folder = params.folder || 'INBOX';
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
  const query = buildSearchQuery(params);
  return withClient(settings, async client => {
    const lock = await openReadOnly(client, folder);
    try {
      const uids = (await client.search(query, { uid: true })) || [];
      const newest = [...uids].sort((a, b) => b - a).slice(0, limit);
      if (newest.length === 0) return { folder, totalMatches: 0, messages: [] };
      const fetched = await client.fetchAll(
        newest.join(','),
        { uid: true, envelope: true, flags: true, internalDate: true, size: true, bodyStructure: true },
        { uid: true }
      );
      const messages = fetched.map(toSummary).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
      return { folder, totalMatches: uids.length, messages };
    } finally {
      lock.release();
    }
  });
}

async function openReadOnly(client: ReadOnlyClient, folder: string) {
  try {
    return await client.getMailboxLock(folder);
  } catch {
    throw new MailError(`Folder "${folder}" was not found. Use list_folders to see the exact folder paths.`);
  }
}

async function readStream(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    chunks.push(buf);
    if (total >= maxBytes) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface FullMessage extends MessageSummary {
  folder: string;
  cc: string[];
  replyTo: string[];
  messageId?: string;
  body: string;
  bodyFormat: 'text' | 'html-converted' | 'none';
  truncated: boolean;
  attachmentList: Omit<AttachmentInfo, 'part'>[];
}

export async function getMessage(
  settings: ImapSettings,
  params: { folder?: string; uid: number; maxChars?: number }
): Promise<FullMessage> {
  const folder = params.folder || 'INBOX';
  const maxChars = Math.min(Math.max(params.maxChars ?? 20_000, 500), 100_000);
  return withClient(settings, async client => {
    const lock = await openReadOnly(client, folder);
    try {
      const msg = await client.fetchOne(
        String(params.uid),
        { uid: true, envelope: true, flags: true, internalDate: true, size: true, bodyStructure: true },
        { uid: true }
      );
      if (!msg) throw new MailError(`No message with uid ${params.uid} in "${folder}".`);

      const summary = toSummary(msg);
      const textPart = pickTextPart(msg.bodyStructure);
      let body = '';
      let bodyFormat: FullMessage['bodyFormat'] = 'none';
      if (textPart) {
        const dl = await client.download(String(params.uid), textPart.part, { uid: true, maxBytes: MAX_TEXT_PART_BYTES });
        if ('content' in dl && dl.content) {
          const raw = await readStream(dl.content, MAX_TEXT_PART_BYTES);
          body = textPart.html ? htmlToText(raw) : raw.replace(/\r\n/g, '\n').trim();
          bodyFormat = textPart.html ? 'html-converted' : 'text';
        }
      }
      const truncated = body.length > maxChars;
      if (truncated) body = body.slice(0, maxChars);

      return {
        ...summary,
        folder,
        cc: formatAddresses(msg.envelope?.cc),
        replyTo: formatAddresses(msg.envelope?.replyTo),
        messageId: msg.envelope?.messageId,
        body,
        bodyFormat,
        truncated,
        attachmentList: attachmentsOf(msg.bodyStructure).map(({ part: _part, ...rest }) => rest)
      };
    } finally {
      lock.release();
    }
  });
}
