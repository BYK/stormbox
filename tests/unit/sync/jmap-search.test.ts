import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bootTestEngine } from '../../../src/db/bootstrap-memory';
import { makeHandlers } from '../../../src/db/handlers';
import { DB_RPC } from '../../../src/db/protocol';
import { emailToRecord } from '../../../src/sync/backends/jmap/messages';
import { searchJmapMail } from '../../../src/sync/backends/jmap/search';
import type { AccountRow } from '../../../src/types/db';
import { MockTransport, mockSession } from './_mock-transport';

let engine: Awaited<ReturnType<typeof bootTestEngine>>;
let handlers: ReturnType<typeof makeHandlers>;
let account: AccountRow;

const email = (id: string, mailboxIds: Record<string, boolean> = { archive: true }) => ({
  id,
  mailboxIds,
  subject: 'Project update',
  receivedAt: '2024-01-01T10:00:00Z',
  from: [{ email: 'sender@example.com' }],
  cc: [{ name: 'Finance', email: 'finance@example.com' }],
  keywords: {},
});

function seedAccount(remoteAccountId = 'owner') {
  return handlers[DB_RPC.ACCOUNT_UPSERT]({
    displayName: 'Owner',
    primaryEmail: 'owner@example.com',
    serverOrigin: 'https://mail.example.com',
    remoteAccountId,
    isPrimary: remoteAccountId === 'owner',
  }).then(({ row }) => row as AccountRow);
}

async function seedFolder(remoteId: string, role: string, accountId = account.id) {
  await handlers[DB_RPC.FOLDER_UPSERT_MANY]({
    accountId,
    folders: [{ remoteId, role, name: remoteId }],
  });
}

beforeEach(async () => {
  engine = await bootTestEngine();
  handlers = makeHandlers(engine);
  account = await seedAccount();
  await seedFolder('inbox', 'inbox');
});

afterEach(async () => {
  await engine.close();
});

describe('JMAP full-mail search', () => {
  it('loads older archived mail, its mailbox, and its addresses without changing the inbox sync state', async () => {
    await handlers[DB_RPC.SYNC_STATE_SET]({ accountId: account.id, objectType: 'Email', state: 'before-search' });
    await handlers[DB_RPC.FOLDER_WINDOW_PERSIST_BATCH]({
      accountId: account.id, folderId: (await handlers[DB_RPC.FOLDER_BY_ROLE]({ accountId: account.id, role: 'inbox' })).id,
      folderRemoteId: 'inbox', queryState: 'inbox-before-search', total: 1, ids: ['recent'],
      messages: [emailToRecord(email('recent', { inbox: true }))],
    });
    const transport = new MockTransport();
    transport.handle('Email/query', (params) => {
      expect(params).toMatchObject({
        accountId: 'owner', position: 0, limit: 60, calculateTotal: true,
        sort: [{ property: 'receivedAt', isAscending: false }],
        filter: { operator: 'AND', conditions: [{ text: 'Finance' }, { text: '"invoice number"' }] },
      });
      return { ids: ['old'], position: 0, total: 1, queryState: 'search' };
    });
    transport.handle('Email/get', ({ ids }) => {
      expect(ids).toEqual(['old']);
      return { state: 'newer-email-state', list: [email('old')] };
    });
    transport.handle('Mailbox/get', ({ ids }) => {
      expect(ids).toEqual(['archive']);
      return { state: 'mailbox-state', list: [{ id: 'archive', role: 'archive', name: 'Archive' }] };
    });

    const page = await searchJmapMail({ transport, account, handlers, query: 'Finance "invoice number"', position: 0 });

    expect(page).toMatchObject({ hits: [{
      folder: { remote_id: 'archive' }, row: { remote_id: 'old', subject: 'Project update' },
    }] });
    expect(page.nextPosition).toBeUndefined();
    expect(transport.requests[0].methodCalls[1][1]['#ids']).toEqual({ resultOf: 'q1', name: 'Email/query', path: '/ids' });
    expect(await handlers[DB_RPC.MESSAGE_LIST_ADDRESSES]({ messageId: page.hits[0].row.id }))
      .toContainEqual(expect.objectContaining({ kind: 'cc', email: 'finance@example.com' }));
    expect(await handlers[DB_RPC.SYNC_STATE_GET]({ accountId: account.id, objectType: 'Email' }))
      .toMatchObject({ state: 'before-search' });
    expect(await engine.all('SELECT query_state, total FROM query_views')).toEqual([{ query_state: 'inbox-before-search', total: 1 }]);
    expect(await engine.all('SELECT remote_id FROM query_view_items')).toEqual([{ remote_id: 'recent' }]);
  });

  it('pages using server positions and preserves query ordering despite Email/get ordering', async () => {
    await seedFolder('archive', 'archive');
    const transport = new MockTransport(mockSession({ core: { maxObjectsInGet: 2 } }));
    transport.handle('Email/query', ({ position, limit }) => {
      expect(limit).toBe(2);
      return { position, ids: position === 0 ? ['old1', 'old2'] : ['old3'], total: 3, queryState: 'search' };
    });
    transport.handle('Email/get', ({ ids }) => ({ list: [...ids].reverse().map((id) => email(id)) }));
    const page1 = await searchJmapMail({ transport, account, handlers, query: 'project', position: 0 });
    const page2 = await searchJmapMail({ transport, account, handlers, query: 'project', position: page1.nextPosition! });
    expect(page1.hits.map(({ row }) => row.remote_id)).toEqual(['old1', 'old2']);
    expect(page1.nextPosition).toBe(2);
    expect(page2.hits.map(({ row }) => row.remote_id)).toEqual(['old3']);
    expect(page2.nextPosition).toBeUndefined();
  });

  it('searches downloaded body and envelope data in the requested account, once per message', async () => {
    await seedFolder('archive', 'archive');
    await seedFolder('sent', 'sent');
    const shared = await seedAccount('shared');
    await seedFolder('shared-inbox', 'inbox', shared.id);
    await handlers[DB_RPC.MESSAGE_PERSIST_SEARCH_PAGE]({
      accountId: account.id, startedAt: Date.now(),
      messages: [
        emailToRecord(email('main', { archive: true, sent: true })),
        emailToRecord(email('other')),
      ],
    });
    await handlers[DB_RPC.MESSAGE_PERSIST_SEARCH_PAGE]({
      accountId: shared.id, startedAt: Date.now(),
      messages: [emailToRecord(email('shared', { 'shared-inbox': true }))],
    });
    const main = await handlers[DB_RPC.MESSAGE_GET_BY_REMOTE]({ accountId: account.id, remoteId: 'main' });
    await engine.run(
      `INSERT INTO body_values(message_id, part_id, kind, value, fetched_at, last_accessed_at)
       VALUES (?, '1', 'text', 'Hidden invoice number only in the cached body', 0, 0)`,
      [main.id],
    );

    const matches = await handlers[DB_RPC.MESSAGE_SEARCH_DOWNLOADED]({
      accountId: account.id, query: 'Finance "INVOICE NUMBER"',
    });
    expect(matches).toMatchObject([{ row: { id: main.id }, folder: { remote_id: 'sent' } }]);
    const all = await handlers[DB_RPC.MESSAGE_SEARCH_DOWNLOADED]({ accountId: account.id, query: 'project' });
    const next = await handlers[DB_RPC.MESSAGE_SEARCH_DOWNLOADED]({ accountId: account.id, query: 'project', position: 1 });
    expect(new Set(all.map(({ row }) => row.remote_id))).toEqual(new Set(['main', 'other']));
    expect(next).toEqual(all.slice(1));

    const foreign = await handlers[DB_RPC.MESSAGE_GET_BY_REMOTE]({ accountId: shared.id, remoteId: 'shared' });
    const other = all.find(({ row }) => row.remote_id === 'other')!.row;
    await engine.run('UPDATE messages SET is_flagged = 1 WHERE id = ?', [main.id]);
    const refreshed = await handlers[DB_RPC.MESSAGE_READ_SEARCH_HITS]({
      accountId: account.id, ids: [foreign.id, main.id, other.id, main.id],
    });
    expect(refreshed.map(({ row, folder }) => [row.id, row.is_flagged, folder.remote_id])).toEqual([
      [main.id, 1, 'sent'], [other.id, 0, 'archive'],
    ]);
  });

  it('preserves newer cached flags while preparing search result rows', async () => {
    await seedFolder('archive', 'archive');
    const fresh = emailToRecord({ ...email('existing'), keywords: { $seen: true } });
    await handlers[DB_RPC.MESSAGE_PERSIST_SEARCH_PAGE]({
      accountId: account.id, startedAt: Date.now(), messages: [fresh],
    });
    const [hit] = await handlers[DB_RPC.MESSAGE_PERSIST_SEARCH_PAGE]({
      accountId: account.id, startedAt: 0, messages: [emailToRecord(email('existing'))],
    });
    expect(hit.row.is_seen).toBe(1);
  });

  it('discards a cancelled network response and keeps search terms out of server error messages', async () => {
    const transport = new MockTransport();
    const controller = new AbortController();
    transport.handle('Email/query', () => ({ ids: ['aborted'], position: 0, total: 1, queryState: 'search' }));
    transport.handle('Email/get', () => {
      controller.abort();
      return { list: [email('aborted')] };
    });
    await expect(searchJmapMail({
      transport, account, handlers, query: 'secret', position: 0, signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await engine.all('SELECT remote_id FROM messages')).toEqual([]);
    transport.handleError('Email/query', { type: 'unsupportedFilter', description: 'secret' });
    await expect(searchJmapMail({ transport, account, handlers, query: 'secret', position: 0 }))
      .rejects.toThrow(/^Could not search mail on the server\.$/);
  });
});
