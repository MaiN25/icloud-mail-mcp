import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ImapFlow } from 'imapflow';
import { getMessage, listFolders, searchMessages } from '../src/mail.js';
import {
  ALLOWED_VERBS,
  assertWriteGuard,
  checkCommand,
  installWriteGuard,
  isWriteGuarded,
  readOnlyFacade,
  ReadOnlyViolation
} from '../src/readOnlyImap.js';
import { imapSettings, seedMailbox } from './helpers.js';

const newClient = () => new ImapFlow({ ...imapSettings, doSTARTTLS: false, auth: { user: imapSettings.user, pass: imapSettings.pass }, logger: false });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('checkCommand', () => {
  it('allows exactly the read and session verbs, in any case', () => {
    expect([...ALLOWED_VERBS].sort()).toEqual(
      ['AUTHENTICATE', 'CAPABILITY', 'COMPRESS', 'ENABLE', 'EXAMINE', 'FETCH', 'ID', 'LIST', 'LOGIN', 'LOGOUT', 'LSUB', 'NAMESPACE', 'NOOP', 'SEARCH', 'STARTTLS', 'STATUS', 'XLIST'].sort()
    );
    for (const verb of [...ALLOWED_VERBS, 'UID SEARCH', 'UID FETCH', 'uid fetch', 'examine', ' NOOP ']) {
      expect(() => checkCommand(verb), verb).not.toThrow();
    }
  });

  it('refuses every mutating verb, UID variants and anything malformed', () => {
    const refused = [
      'SELECT', 'STORE', 'COPY', 'MOVE', 'EXPUNGE', 'APPEND', 'CREATE', 'DELETE', 'RENAME', 'SUBSCRIBE', 'UNSUBSCRIBE',
      'SETACL', 'DELETEACL', 'SETQUOTA', 'SETMETADATA', 'IDLE', 'CLOSE', 'UNSELECT', 'GETQUOTA',
      'UID STORE', 'UID COPY', 'UID MOVE', 'UID EXPUNGE', 'UID', 'UID FETCH STORE', 'FETCH STORE', 'NOOP DELETE',
      '', '   ', undefined, null, 42, { toString: () => 'FETCH' }
    ];
    for (const verb of refused) {
      expect(() => checkCommand(verb), String(verb)).toThrow(ReadOnlyViolation);
    }
    expect(() => checkCommand('UID STORE')).toThrow('Refused IMAP command "UID STORE": this server is read-only');
    try {
      checkCommand('APPEND');
    } catch (err) {
      expect((err as Error).name).toBe('ReadOnlyViolation');
    }
  });
});

describe('installWriteGuard without a network', () => {
  it('marks the client and refuses before anything is queued or written', async () => {
    const client = newClient();
    expect(isWriteGuarded(client)).toBe(false);
    expect(installWriteGuard(client)).toBe(client);
    expect(isWriteGuarded(client)).toBe(true);
    const internals = client as unknown as { exec(c: string): Promise<unknown>; requestQueue: unknown[]; tagCounter: number };
    await expect(internals.exec('UID STORE')).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(internals.requestQueue).toHaveLength(0);
    expect(internals.tagCounter).toBe(0);
    // An allowed verb reaches ImapFlow, which fails only because there is no connection.
    await expect(internals.exec('NOOP')).rejects.not.toBeInstanceOf(ReadOnlyViolation);
  });

  it('passes run() results and non-guard errors through unchanged', async () => {
    const client = newClient();
    const internals = client as unknown as { run(c: string): Promise<unknown> };
    const boom = new Error('boom');
    internals.run = vi.fn().mockResolvedValueOnce('fine').mockRejectedValueOnce(boom);
    installWriteGuard(client);
    await expect(internals.run('NOOP')).resolves.toBe('fine');
    await expect(internals.run('NOOP')).rejects.toBe(boom);
  });

  it('only builds the facade on a guarded client', () => {
    expect(() => readOnlyFacade(newClient())).toThrow(/write guard/);
    const facade = readOnlyFacade(installWriteGuard(newClient()));
    expect(Object.keys(facade).sort()).toEqual(['close', 'download', 'fetchAll', 'fetchOne', 'getMailboxLock', 'list', 'logout', 'search']);
  });

  it('forces every facade mailbox lock to read-only', async () => {
    const client = installWriteGuard(newClient());
    const spy = vi.spyOn(client, 'getMailboxLock').mockResolvedValue({ path: 'INBOX', release: () => {} });
    await readOnlyFacade(client).getMailboxLock('INBOX');
    expect(spy).toHaveBeenCalledWith('INBOX', { readOnly: true });
  });
});

describe('assertWriteGuard', () => {
  it('passes with the real guard', async () => {
    await expect(assertWriteGuard()).resolves.toBeUndefined();
  });

  type Exec = (command: string, ...rest: unknown[]) => Promise<unknown>;
  const execOf = (c: ImapFlow) => c as unknown as { exec: Exec };
  /** A real guard, except that `verb` goes straight to ImapFlow. */
  const leaky = (verb: string) => (c: ImapFlow) => {
    const raw = execOf(c).exec.bind(c);
    installWriteGuard(c);
    const guarded = execOf(c).exec;
    execOf(c).exec = (command, ...rest) => (command === verb ? raw(command, ...rest) : guarded(command, ...rest));
    return c;
  };

  it('fails if the guard lets a mutating verb through', async () => {
    await expect(assertWriteGuard(leaky('UID STORE'))).rejects.toThrow('IMAP write guard self-check failed; refusing to start');
    await expect(assertWriteGuard(leaky('SELECT'))).rejects.toThrow(/self-check failed/);
    await expect(assertWriteGuard(leaky('NOOP'))).resolves.toBeUndefined();
  });

  it('fails if the client is not marked as guarded, even when it refuses', async () => {
    const unmarked = (c: ImapFlow) => {
      const raw = execOf(c).exec.bind(c);
      execOf(c).exec = (command, ...rest) => {
        checkCommand(command);
        return raw(command, ...rest);
      };
      return c;
    };
    await expect(assertWriteGuard(unmarked)).rejects.toThrow(/self-check failed/);
    await expect(assertWriteGuard(c => c)).rejects.toThrow(/self-check failed/);
  });

  it('fails if an allowed command no longer reaches ImapFlow', async () => {
    vi.spyOn(ImapFlow.prototype as unknown as { exec(): Promise<unknown> }, 'exec').mockRejectedValue(new ReadOnlyViolation('NOOP'));
    await expect(assertWriteGuard()).rejects.toThrow(/self-check failed/);
  });

  it('fails if a command is sent without an error', async () => {
    vi.spyOn(ImapFlow.prototype as unknown as { exec(): Promise<unknown> }, 'exec').mockResolvedValue({});
    await expect(assertWriteGuard()).rejects.toThrow(/self-check failed/);
  });
});

interface Snapshot {
  folders: Record<string, { messages?: number; unseen?: number }>;
  flags: Record<string, string[]>;
}

/** Reads the mailbox with an unguarded client, read-only, so the check doesn't depend on the guard. */
async function snapshot(): Promise<Snapshot> {
  const client = newClient();
  await client.connect();
  try {
    const folders: Snapshot['folders'] = {};
    const flags: Snapshot['flags'] = {};
    for (const box of await client.list({ statusQuery: { messages: true, unseen: true } })) {
      folders[box.path] = { messages: box.status?.messages, unseen: box.status?.unseen };
      const lock = await client.getMailboxLock(box.path, { readOnly: true });
      try {
        for (const m of await client.fetchAll('1:*', { uid: true, flags: true })) {
          flags[`${box.path}/${m.uid}`] = [...(m.flags ?? [])].sort();
        }
      } finally {
        lock.release();
      }
    }
    return { folders, flags };
  } finally {
    await client.logout();
  }
}

describe('against GreenMail', () => {
  beforeAll(async () => {
    await seedMailbox();
  });

  it('refuses every mutating call and leaves the mailbox unchanged', async () => {
    const before = await snapshot();
    expect(Object.keys(before.folders).sort()).toEqual(['INBOX', 'Odd', 'Receipts']);

    const client = installWriteGuard(newClient());
    await client.connect();
    try {
      await expect(client.mailboxOpen('INBOX')).rejects.toBeInstanceOf(ReadOnlyViolation);
      // EXAMINE is allowed; GreenMail even reports writable PERMANENTFLAGS, so ImapFlow does try each command.
      await client.mailboxOpen('INBOX', { readOnly: true });
      const attempts: Array<[string, () => Promise<unknown>]> = [
        ['messageFlagsAdd', () => client.messageFlagsAdd('1:*', ['\\Seen', '\\Deleted'])],
        ['messageDelete', () => client.messageDelete('1:*')],
        ['messageMove', () => client.messageMove('1:*', 'Receipts')],
        ['append', () => client.append('INBOX', 'Subject: planted\r\n\r\nhello')],
        ['mailboxCreate', () => client.mailboxCreate('Planted')],
        ['mailboxDelete', () => client.mailboxDelete('Receipts')]
      ];
      for (const [name, attempt] of attempts) {
        await expect(attempt(), name).rejects.toBeInstanceOf(ReadOnlyViolation);
      }
    } finally {
      await client.logout();
    }

    expect(await snapshot()).toEqual(before);
  });

  it('the three tools work through the guard', async () => {
    const guarded: ImapFlow[] = [];
    const connect = ImapFlow.prototype.connect;
    vi.spyOn(ImapFlow.prototype, 'connect').mockImplementation(function (this: ImapFlow) {
      guarded.push(this);
      return connect.call(this);
    });
    const folders = await listFolders(imapSettings);
    expect(folders.map(f => f.path).sort()).toEqual(['INBOX', 'Odd', 'Receipts']);
    const found = await searchMessages(imapSettings, { subject: 'invoice' });
    expect(found.messages).toHaveLength(1);
    const msg = await getMessage(imapSettings, { uid: found.messages[0].uid });
    expect(msg.body).toContain('Total: €120.');
    expect(guarded).toHaveLength(3);
    expect(guarded.every(isWriteGuarded)).toBe(true);
  });
});
