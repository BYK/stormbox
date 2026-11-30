import { DB_RPC } from '../../../db/protocol';
import type { AccountRow, FolderRow, JmapMailSearchPage } from '../../../types/db';
import { MAIL_SEARCH_PAGE_SIZE, mailSearchTerms } from '../../../utils/mail-search-query';
import { pickResponseById } from './invoke';
import { maxObjectsInGet } from './limits';
import { MAILBOX_PROPERTIES, persistMailboxes } from './mailboxes';
import { EMAIL_LIST_PROPERTIES, emailToRecord } from './messages';
import { JMAP_CAPS } from './transport';

const searchCapabilities = [JMAP_CAPS.CORE, JMAP_CAPS.MAIL];

export async function searchJmapMail({ transport, account, handlers, query, position, signal }: {
  transport: Parameters<typeof maxObjectsInGet>[0] & {
    request: (
      using: string[], methodCalls: [string, object, string][],
      opts: { signal?: AbortSignal; includeErrorDetail: boolean },
    ) => Promise<unknown>;
  };
  account: AccountRow;
  handlers: Record<string, (params: any) => Promise<any>>;
  query: string;
  position: number;
  signal?: AbortSignal;
}): Promise<JmapMailSearchPage> {
  if (!Number.isSafeInteger(position) || position < 0) throw new Error('Invalid search result position.');
  const terms = mailSearchTerms(query);
  if (!terms.length) return { hits: [] };
  signal?.throwIfAborted();

  const startedAt = Date.now();
  const cap = maxObjectsInGet(transport);
  const limit = Math.min(MAIL_SEARCH_PAGE_SIZE, cap);
  const accountId = account.remote_account_id;
  // RFC 8621 §4.4.1. Separate text conditions let terms match across fields.
  const conditions = terms.map((term) => ({ text: /\s/.test(term) ? `"${term}"` : term }));
  const filter = conditions.length === 1 ? conditions[0] : { operator: 'AND', conditions };
  const options = { signal, includeErrorDetail: false };
  const result = await transport.request(searchCapabilities, [
    ['Email/query', { accountId, filter, sort: [{ property: 'receivedAt', isAscending: false }],
      position, limit, calculateTotal: true }, 'q1'],
    ['Email/get', { accountId, '#ids': { resultOf: 'q1', name: 'Email/query', path: '/ids' },
      properties: EMAIL_LIST_PROPERTIES }, 'g1'],
  ], options);
  signal?.throwIfAborted();

  const page = pickResponseById(result, 'Email/query', 'q1');
  const fetched = pickResponseById(result, 'Email/get', 'g1');
  if (!Array.isArray(page?.ids) || !Array.isArray(fetched?.list)) {
    throw new Error('Could not search mail on the server.');
  }
  if (!page.ids.length) return { hits: [] };
  if (page.position !== position) throw new Error('The mail search returned an unexpected result page.');

  const emailsById = new Map(fetched.list.map((email) => [email.id, email]));
  const emails = [...new Set<string>(page.ids)].flatMap((id) => emailsById.has(id) ? [emailsById.get(id)] : []);
  const records = emails.map(emailToRecord);
  const mailboxIds = new Set(records.flatMap((record) => record.mailboxIds));
  if (mailboxIds.size) {
    const folders: FolderRow[] = await handlers[DB_RPC.FOLDER_LIST]({ accountId: account.id });
    for (const folder of folders) mailboxIds.delete(folder.remote_id);
    const missing = [...mailboxIds];
    for (let i = 0; i < missing.length; i += cap) {
      signal?.throwIfAborted();
      const resolved = await transport.request(searchCapabilities, [[
        'Mailbox/get', { accountId, ids: missing.slice(i, i + cap), properties: MAILBOX_PROPERTIES }, 'm1',
      ]], options);
      const mailboxes = pickResponseById(resolved, 'Mailbox/get', 'm1')?.list;
      if (!Array.isArray(mailboxes)) throw new Error('Could not load folders for matching mail.');
      signal?.throwIfAborted();
      await persistMailboxes({ account, mailboxes, handlers });
    }
  }
  signal?.throwIfAborted();
  const hits = await handlers[DB_RPC.MESSAGE_PERSIST_SEARCH_PAGE]({ accountId: account.id, messages: records, startedAt });
  const next = position + page.ids.length;
  const effectiveLimit = Number.isSafeInteger(page.limit) && page.limit > 0 ? Math.min(limit, page.limit) : limit;
  const more = Number.isSafeInteger(page.total) ? next < page.total : page.ids.length >= effectiveLimit;
  return more ? { hits, nextPosition: next } : { hits };
}
