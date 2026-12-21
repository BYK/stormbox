import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootTestEngine } from '../../../src/db/bootstrap-memory';
import { makeHandlers } from '../../../src/db/handlers';
import { createMessageSearchIndexer, indexPendingMessages, messageSearchExpression } from '../../../src/db/message-search-index';
import { DB_RPC } from '../../../src/db/protocol';

let engine: Awaited<ReturnType<typeof bootTestEngine>>;
let handlers: ReturnType<typeof makeHandlers>;

const record = (remoteId: string, fields: Record<string, unknown> = {}) => ({
  remoteId, mailboxIds: ['inbox'], subject: 'Weekly notes', preview: 'Nothing new', receivedAt: 1,
  addresses: [{ kind: 'from', position: 0, name: 'Sam', email: 'sam@example.com' }], keywords: [], ...fields,
});
const persist = (...messages: ReturnType<typeof record>[]) => handlers[DB_RPC.MESSAGE_PERSIST_SEARCH_PAGE]({
  accountId: 1, messages, startedAt: Date.now(),
});
async function search(query: string) {
  const hits = await handlers[DB_RPC.MESSAGE_SEARCH_DOWNLOADED]({ accountId: 1, query });
  return hits.map(({ row }) => row.remote_id).sort();
}
const candidates = async (term: string) => (await engine.all(
  'SELECT rowid FROM message_search WHERE message_search MATCH ?', [messageSearchExpression([term])],
)).length;
async function pending() {
  return Number((await engine.get('SELECT count(*) AS n FROM message_search_pending')).n);
}

beforeEach(async () => {
  engine = await bootTestEngine();
  handlers = makeHandlers(engine);
  await engine.run(`INSERT INTO accounts (id, server_origin, remote_account_id, created_at, updated_at)
    VALUES (1, 'https://jmap.example', 'one', 1, 1)`);
  await handlers[DB_RPC.FOLDER_UPSERT_MANY]({ accountId: 1, folders: [{ remoteId: 'inbox', role: 'inbox', name: 'Inbox' }] });
});
afterEach(async () => {
  vi.useRealTimers();
  await engine.close();
});

describe('downloaded message search index', () => {
  it('returns the same matches before and after messages are indexed', async () => {
    await persist(
      record('subject', { subject: 'Invoice 42' }),
      record('cc', { addresses: [{ kind: 'cc', position: 0, name: 'Finance', email: 'invoices@example.com' }] }),
      record('quote', { preview: 'He said "voilà" twice' }),
      record('scattered', { subject: 'inv nvo voi oic ice' }),
    );
    const expected = { invoice: ['cc', 'subject'], voic: ['cc', 'subject'], '42': ['subject'], 'voilà': ['quote'], 'invoice 42': ['subject'], zebra: [] };
    for (const [query, ids] of Object.entries(expected)) expect(await search(query)).toEqual(ids);
    expect(await indexPendingMessages(engine)).toBe(4);
    expect(await pending()).toBe(0);
    for (const [query, ids] of Object.entries(expected)) expect(await search(query)).toEqual(ids);
  });

  it('finds changed text at once and reindexes it, along with bodies and removals', async () => {
    const [{ row }] = await persist(record('one'));
    await indexPendingMessages(engine);
    await persist(record('one'));
    expect(await pending()).toBe(0);

    await persist(record('one', { subject: 'Renamed budget' }));
    expect(await search('budget')).toEqual(['one']);
    await indexPendingMessages(engine);
    expect(await search('budget')).toEqual(['one']);
    expect(await candidates('weekly')).toBe(0);

    await engine.run(`INSERT INTO body_values(message_id, part_id, kind, value, fetched_at, last_accessed_at)
      VALUES (?, '1', 'text', 'The umbrella clause', 1, 1)`, [row.id]);
    expect(await search('umbrella')).toEqual(['one']);
    await indexPendingMessages(engine);
    expect(await search('umbrella')).toEqual(['one']);

    await engine.run('DELETE FROM messages WHERE id = ?', [row.id]);
    await indexPendingMessages(engine);
    expect(await candidates('umbrella')).toBe(0);
    expect(await pending()).toBe(0);
  });

  it('drops a superseded search before it reads any mail', async () => {
    await expect(handlers[DB_RPC.MESSAGE_SEARCH_DOWNLOADED](
      { accountId: 1, query: 'invoice' }, { signal: AbortSignal.abort() },
    )).rejects.toThrow();
  });

  it('indexes scheduled work in batches and stops cleanly', async () => {
    await persist(...Array.from({ length: 130 }, (_, i) => record(`m${i}`)));
    const indexer = createMessageSearchIndexer(engine);
    indexer.schedule(0);
    await vi.waitFor(async () => expect(await pending()).toBe(0));
    await indexer.stop();
    await persist(record('late'));
    indexer.schedule(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await pending()).toBe(1);
  });
});
