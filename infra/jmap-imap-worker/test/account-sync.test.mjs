import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('wrangler'))('esbuild');
const transport = Symbol.for('stormbox.test.imap');
let AccountState;
let MailTransportError;

before(async () => {
  const modules = {
    'cloudflare:workers': 'export class DurableObject { constructor(ctx, env) { Object.assign(this, {ctx, env}); } }',
    './mail-transport': `
      export class MailTransportError extends Error { constructor(code) { super(code); this.code = code; } }
      export const listMessages = (...args) => globalThis[Symbol.for('stormbox.test.imap')].listMessages(...args);
      export const listMailboxWindows = (...args) => globalThis[Symbol.for('stormbox.test.imap')].listMailboxWindows(...args);
      export const createImapSession = (...args) => globalThis[Symbol.for('stormbox.test.imap')].createImapSession(...args);
      export const runMessageBatch = (...args) => globalThis[Symbol.for('stormbox.test.imap')].runMessageBatch(...args);
      export const patchMailboxKeywords = (...args) => globalThis[Symbol.for('stormbox.test.imap')].patchMailboxKeywords(...args);
      export const readMessagePreviews = () => ({});
      export const verifyImapAccount = () => {};
    `,
    './push': `
      export const hasPushSubscribers = () => true;
      export const notifyArrival = () => true;
      export const observePushConversations = () => true;
      export const pushAttentionStates = () => null;
    `,
  };
  const files = await build({
    stdin: { contents: `export { AccountState } from './account'; export { MailTransportError } from './mail-transport';`,
      resolveDir: fileURLToPath(new URL('../src/', import.meta.url)) },
    bundle: true, platform: 'node', format: 'esm', write: false,
    plugins: [{ name: 'test-connections', setup(plugin) {
      plugin.onResolve({ filter: /^(cloudflare:workers|\.\/mail-transport|\.\/push)$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      plugin.onLoad({ namespace: 'fixture', filter: /.*/ }, ({ path }) => ({ contents: modules[path] }));
    } }],
  });
  ({ AccountState, MailTransportError } = await import(`data:text/javascript;base64,${Buffer.from(files.outputFiles[0].text).toString('base64')}`));
});

const account = { id: 'work', email: 'me@example.test', imap: { host: 'imap.example.test', user: 'me', password: 'fixture-password' } };
const folder = { path: 'INBOX', name: 'Inbox', specialUse: null, delimiter: null };
const receivedAt = '2026-11-20T12:00:00.000Z';
const message = { uid: 10, subject: 'Hello', receivedAt, from: [], to: [], cc: [], replyTo: [], references: [],
  inReplyTo: null, messageId: null, keywords: [], labels: [], gmailLabels: false, seen: false, flagged: false, size: 10 };
const window = { mailbox: 'INBOX', uidValidity: '1', total: 1, complete: true, minUid: 10, messages: [message] };

function fixture(t, mailer, accountName = account.id) {
  const db = new DatabaseSync(':memory:');
  globalThis[transport] = mailer;
  t.after(() => { db.close(); delete globalThis[transport]; });
  let nextAlarm = null;
  let alarmWrites = 0;
  const store = new AccountState({
    id: { name: accountName },
    waitUntil() {},
    storage: {
      sql: { exec(query, ...params) {
        if (query.trimStart().startsWith('CREATE TABLE')) { db.exec(query); return; }
        const rows = db.prepare(query).all(...params);
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows.values() };
      } },
      transactionSync(task) {
        db.exec('BEGIN');
        try { const result = task(); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      },
      async getAlarm() { return nextAlarm; },
      async setAlarm(at) { nextAlarm = at; alarmWrites += 1; },
      async deleteAll() {},
      async deleteAlarm() { nextAlarm = null; },
    },
  }, { IMAP_ACCOUNTS: JSON.stringify([account]) });
  return { store, alarmWrites: () => alarmWrites };
}

test('direct reads reuse the account session, replace credentials, and stop after disconnect', async (t) => {
  const sessions = [];
  const managed = { ...account, id: 'managed_work' };
  const { store } = fixture(t, { createImapSession(connection) {
    const session = {
      connection,
      closed: false,
      close() { this.closed = true; },
      readMessage: async (_mailbox, _validity, uid) => ({ uid }),
      readMessageAttachment: async (_mailbox, _validity, uid, part) => ({ uid, part }),
    };
    sessions.push(session);
    return session;
  } }, managed.id);
  assert.deepEqual(await store.readImapMessage(account, 'INBOX', '1', 44), { error: 'message_not_found' });
  assert.deepEqual(await store.readImapMessage(managed, 'INBOX', '1', 44), { value: { uid: 44 } });
  assert.deepEqual(await store.readImapAttachment(managed, 'INBOX', '1', 44, '2'), { value: { uid: 44, part: '2' } });
  assert.equal(sessions.length, 1);

  const fresh = { ...managed, imap: { ...managed.imap, password: 'rotated-password' } };
  assert.deepEqual(await store.readImapMessage(fresh, 'INBOX', '1', 45), { value: { uid: 45 } });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].closed, true);
  assert.equal(sessions[1].connection, fresh);
  await store.forgetManagedMailbox();
  assert.equal(sessions[1].closed, true);
  assert.deepEqual(await store.readImapMessage(fresh, 'INBOX', '1', 45), { error: 'message_not_found' });
  assert.equal(sessions.length, 2);
});

test('concurrent folder reads share one connection until invalidation after a write', async (t) => {
  const reads = [];
  const { store } = fixture(t, { listMessages: () => {
    const operation = Promise.withResolvers();
    reads.push(operation);
    return operation.promise;
  } });
  const read = () => store.liveFolder(account, 'INBOX', 50);
  const first = read();
  const joined = read();
  assert.equal(reads.length, 1);
  store.invalidateFolders(account.id);
  const afterWrite = read();
  assert.equal(reads.length, 2);
  reads[0].resolve(window);
  assert.deepEqual(await first, { error: 'incomplete_window' });
  assert.deepEqual(await joined, { error: 'incomplete_window' });
  const joinedAfterWrite = read();
  assert.equal(reads.length, 2);
  reads[1].reject(new MailTransportError('mail_timeout'));
  assert.deepEqual(await afterWrite, { error: 'mail_timeout' });
  assert.deepEqual(await joinedAfterWrite, { error: 'mail_timeout' });
  const retry = read();
  assert.equal(reads.length, 3);
  reads[2].resolve(window);
  assert.deepEqual(await retry, window);
});

test('message writes use their own batch and invalidate concurrent folder reads before acknowledging', async (t) => {
  const runningFolder = Promise.withResolvers();
  const operations = [{ uid: 44, type: 'move', role: 'trash' }, { uid: 45, type: 'flags', flags: { seen: true } }];
  const { store } = fixture(t, {
    listMessages: () => runningFolder.promise,
    runMessageBatch: async (connection, mailbox, validity, batch, budget, timeout, deferred) => {
      assert.equal(connection, account);
      assert.equal(mailbox, 'INBOX');
      assert.equal(validity, '1');
      assert.deepEqual(batch, operations);
      assert.equal(budget.bodyBytes, 0);
      assert.equal(timeout, 500);
      assert.deepEqual([...deferred], [46]);
      deferred.add(45);
      return [{ value: { status: 'moved' } }, { error: 'mail_timeout' }];
    },
  });
  const folderRead = store.liveFolder(account, 'INBOX', 50);
  assert.deepEqual(await store.writeImapMessages(account, 'INBOX', '1', operations, 500, [46]), {
    outcomes: [{ value: { status: 'moved' } }, { error: 'mail_timeout' }], blocked: [46, 45],
  });
  runningFolder.resolve(window);
  assert.deepEqual(await folderRead, { error: 'incomplete_window' });
});

test('a slow JMAP refresh leaves cached reads and keyword writes available', { timeout: 3000 }, async (t) => {
  const scans = [];
  const { store } = fixture(t, {
    listMailboxWindows() {
      const scan = Promise.withResolvers();
      scans.push(scan);
      return scan.promise;
    },
    patchMailboxKeywords: async () => [{ uid: 10, keywords: { $flagged: true } }],
  });
  const cached = store.reconcile([{ ...folder, role: 'inbox', uidValidity: '1', total: 1, complete: true,
    messages: [{ ...message, keywords: {}, messageId: [] }] }]);
  const cachedRow = cached.messages[0];
  assert.deepEqual(await store.refresh(account.id), cached);
  const finished = store.refresh(account.id, { force: true });
  assert.equal(scans.length, 1);
  const update = await store.setKeywords(account, [{ id: cachedRow.id, keyword: '$flagged', add: true }], cached.state);
  assert.deepEqual(update.updated, [cachedRow.id]);
  scans[0].resolve({ folders: [folder], windows: [window], failedFolders: [], nextFolder: 0 });
  assert.deepEqual((await finished).messages[0].keywords, { $flagged: true });
  await store.refresh(account.id);
  assert.equal(scans.length, 2);
  const reconciled = store.refresh(account.id, { force: true });
  scans[1].resolve({ folders: [folder], windows: [{ ...window, messages: [{ ...message, flagged: true }] }],
    failedFolders: [], nextFolder: 0 });
  assert.deepEqual((await reconciled).messages[0].keywords, { $flagged: true });
  await store.refresh(account.id);
  assert.equal(scans.length, 2);
});

test('a push poll shares a live Inbox read and schedules the next alarm after transport failure', async (t) => {
  const read = Promise.withResolvers();
  let listCalls = 0;
  const { store, alarmWrites } = fixture(t, { listMessages() { listCalls += 1; return read.promise; } });
  await store.watch(60);
  const poll = store.alarm();
  await setImmediate();
  assert.equal(listCalls, 1);
  const live = store.liveFolder(account, 'INBOX', 50);
  assert.equal(listCalls, 1);
  read.reject(new MailTransportError('mail_timeout'));
  await poll;
  assert.deepEqual(await live, { error: 'mail_timeout' });
  assert.equal(alarmWrites(), 2);
});

test('a successful push poll updates the Inbox cache without reading the account snapshot', async (t) => {
  const { store, alarmWrites } = fixture(t, { listMessages: async () => window });
  const snapshot = t.mock.method(store, 'snapshot');
  await store.watch(60);
  await store.alarm();

  assert.equal(snapshot.mock.callCount(), 0);
  const saved = store.snapshot();
  assert.equal(saved.total, 1);
  assert.equal(saved.messages[0].uid, message.uid);
  assert.equal(saved.mailboxes[0].role, 'inbox');
  assert.equal(alarmWrites(), 2);
});
