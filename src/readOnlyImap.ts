import { ImapFlow, type MailboxLockObject } from 'imapflow';

/**
 * Structural write guard for ImapFlow.
 *
 * Every IMAP command ImapFlow 2.15 sends starts in its internal `exec(command, attributes, options)`:
 * it is the only place that queues a command for the socket (see node_modules/imapflow/dist/esm/imap-flow.js).
 * Other socket writes are continuations of a command exec() already accepted (literal data,
 * AUTHENTICATE responses, IDLE's DONE). So an allowlist on exec() decides what can reach the server.
 */

export class ReadOnlyViolation extends Error {
  constructor(command: string) {
    super(`Refused IMAP command "${command}": this server is read-only`);
    this.name = 'ReadOnlyViolation';
  }
}

/** Verbs that only read or set up the session. SELECT, STORE, COPY, MOVE, EXPUNGE, APPEND, CREATE, DELETE, RENAME, (UN)SUBSCRIBE, IDLE etc. are absent. */
export const ALLOWED_VERBS: ReadonlySet<string> = new Set([
  'CAPABILITY', 'ID', 'LOGIN', 'AUTHENTICATE', 'ENABLE', 'NAMESPACE', 'LIST', 'LSUB', 'XLIST',
  'STATUS', 'EXAMINE', 'SEARCH', 'FETCH', 'NOOP', 'LOGOUT', 'COMPRESS', 'STARTTLS'
]);
const ALLOWED_UID_VERBS: ReadonlySet<string> = new Set(['SEARCH', 'FETCH']);

/** Throws ReadOnlyViolation unless the command line's verb is on the allowlist. */
export function checkCommand(command: unknown): void {
  const words = typeof command === 'string' ? command.trim().toUpperCase().split(/\s+/) : [];
  const [verb, sub] = words;
  const allowed = verb === 'UID' ? words.length === 2 && ALLOWED_UID_VERBS.has(sub) : words.length === 1 && ALLOWED_VERBS.has(verb);
  if (!allowed) throw new ReadOnlyViolation(String(command));
}

const GUARD = Symbol('readOnlyGuard');

interface Internals {
  exec(command: unknown, ...rest: unknown[]): Promise<unknown>;
  run(command: string, ...rest: unknown[]): Promise<unknown>;
  [GUARD]?: true;
}

/** Installs the guard on one ImapFlow instance and returns it. */
export function installWriteGuard(client: ImapFlow): ImapFlow {
  const c = client as unknown as Internals;
  const exec = c.exec.bind(client);
  const run = c.run.bind(client);
  let refused: ReadOnlyViolation | undefined;
  c.exec = (command, ...rest) => {
    try {
      checkCommand(command);
    } catch (err) {
      refused = err as ReadOnlyViolation;
      return Promise.reject(err);
    }
    return exec(command, ...rest);
  };
  // ImapFlow's command handlers turn some exec() failures into a plain `false` (STORE, MOVE, EXPUNGE).
  // run() is the dispatcher every public method goes through, so re-raise a refusal there.
  c.run = async (command, ...rest) => {
    refused = undefined;
    let result: unknown;
    try {
      result = await run(command, ...rest);
    } catch (err) {
      throw refused ?? err;
    }
    if (refused) throw refused;
    return result;
  };
  c[GUARD] = true;
  return client;
}

export function isWriteGuarded(client: ImapFlow): boolean {
  return (client as unknown as Internals)[GUARD] === true;
}

/** The only client surface mail.ts gets: read methods, and mailbox locks that are always read-only (EXAMINE). */
export interface ReadOnlyClient {
  list: ImapFlow['list'];
  getMailboxLock(path: string): Promise<MailboxLockObject>;
  search: ImapFlow['search'];
  fetchAll: ImapFlow['fetchAll'];
  fetchOne: ImapFlow['fetchOne'];
  download: ImapFlow['download'];
  logout: ImapFlow['logout'];
  close: ImapFlow['close'];
}

export function readOnlyFacade(client: ImapFlow): ReadOnlyClient {
  if (!isWriteGuarded(client)) throw new Error('readOnlyFacade needs a client with the write guard installed');
  return {
    list: client.list.bind(client),
    getMailboxLock: path => client.getMailboxLock(path, { readOnly: true }),
    search: client.search.bind(client),
    fetchAll: client.fetchAll.bind(client),
    fetchOne: client.fetchOne.bind(client),
    download: client.download.bind(client),
    logout: client.logout.bind(client),
    close: client.close.bind(client)
  };
}

/**
 * Startup self-check, no network: a guarded client must refuse a mutating verb with ReadOnlyViolation
 * and pass an allowed one through to ImapFlow (which then fails only because it isn't connected).
 */
export async function assertWriteGuard(install: (client: ImapFlow) => ImapFlow = installWriteGuard): Promise<void> {
  const client = install(new ImapFlow({ host: '127.0.0.1', port: 1, auth: { user: 'x', pass: 'x' }, logger: false }));
  const c = client as unknown as Internals;
  const outcome = async (command: string) => {
    try {
      await c.exec(command);
      return 'sent';
    } catch (err) {
      return err instanceof ReadOnlyViolation ? 'refused' : 'passed';
    }
  };
  const ok = isWriteGuarded(client) && (await outcome('UID STORE')) === 'refused' && (await outcome('SELECT')) === 'refused' && (await outcome('NOOP')) === 'passed';
  if (!ok) throw new Error('IMAP write guard self-check failed; refusing to start');
}
