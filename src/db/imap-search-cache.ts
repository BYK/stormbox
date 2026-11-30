import type { ImapMessageLocation, ImapSearchHit, RelayMessage } from '../sync/backends/imap/attention-relay';
import { mailSearchTerms } from '../utils/mail-search-query';
import type { Engine } from './engine';

export interface DownloadedImapSearchHit extends ImapSearchHit {
  accountId: string;
}

export const IMAP_SEARCH_LOCATION = 'owner_account_id = ? AND relay_id = ? AND mailbox = ? AND uid_validity = ? AND uid = ?';

export function saveImapSearchHits(db: Pick<Engine, 'run'>, ownerId: number, accountId: string, hits: readonly ImapSearchHit[]) {
  return db.run(`INSERT INTO imap_search_messages
    (owner_account_id, relay_id, mailbox, uid_validity, uid, message_json, special_use, cached_at)
    SELECT a.owner_account_id, a.relay_id, json_extract(h.value, '$.mailbox'),
      json_extract(h.value, '$.uidValidity'), json_extract(h.value, '$.message.uid'),
      json_extract(h.value, '$.message'), json_extract(h.value, '$.specialUse'), ?
    FROM attention_imap_accounts a, json_each(?) h
    WHERE a.owner_account_id = ? AND a.relay_id = ?
    ON CONFLICT (owner_account_id, relay_id, mailbox, uid_validity, uid) DO UPDATE SET
      message_json = excluded.message_json, special_use = excluded.special_use, cached_at = excluded.cached_at`,
  [Date.now(), JSON.stringify(hits), ownerId, accountId]);
}

export async function readImapSearchHits(db: Pick<Engine, 'all'>, ownerId: number, query: string,
  include: readonly ImapMessageLocation[]): Promise<DownloadedImapSearchHit[]> {
  const terms = mailSearchTerms(query).map((term) => term.toLowerCase());
  if (!terms.length) return [];
  const requested = new Set(include.map(({ accountId, mailbox, uidValidity, uid }) =>
    JSON.stringify([accountId, mailbox, uidValidity, uid])));
  const rows = await db.all(`WITH windows AS (
    SELECT relay_id, mailbox, uid_validity, messages_json, last_synced_at AS cached_at FROM attention_imap_accounts
      WHERE owner_account_id = ? AND mailbox IS NOT NULL AND uid_validity IS NOT NULL
    UNION ALL
    SELECT relay_id, mailbox, uid_validity, messages_json, cached_at FROM imap_folder_windows
      WHERE owner_account_id = ? AND mailbox != 'INBOX'
  ), messages AS (
    SELECT relay_id, mailbox, uid_validity, uid, message_json, special_use, cached_at
      FROM imap_search_messages WHERE owner_account_id = ?
    UNION ALL
    SELECT w.relay_id, w.mailbox, w.uid_validity, json_extract(m.value, '$.uid'), m.value, NULL, w.cached_at
      FROM windows w, json_each(w.messages_json) m
  ), deduplicated AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY relay_id, mailbox, uid_validity, uid ORDER BY cached_at DESC) AS duplicate
      FROM messages
  )
  SELECT m.relay_id, m.mailbox, m.uid_validity, m.uid, m.message_json, m.special_use, b.body_text
    FROM deduplicated m LEFT JOIN attention_imap_bodies b ON b.owner_account_id = ?
      AND b.relay_id = m.relay_id AND b.mailbox = m.mailbox AND b.uid_validity = m.uid_validity AND b.uid = m.uid
    WHERE m.duplicate = 1 AND EXISTS (SELECT 1 FROM attention_imap_pairing WHERE owner_account_id = ?)`,
  [ownerId, ownerId, ownerId, ownerId, ownerId]);
  return rows.flatMap((row) => {
    const accountId = String(row.relay_id);
    const mailbox = String(row.mailbox);
    const uidValidity = String(row.uid_validity);
    const uid = Number(row.uid);
    const message: RelayMessage = JSON.parse(String(row.message_json));
    const addresses = [message.from, message.to, message.cc].flatMap((list) => list ?? []);
    const body = String(row.body_text ?? '');
    const text = [message.subject, message.preview, body, ...addresses.flatMap(({ name, address }) => [name, address])].join(' ').toLowerCase();
    if (!requested.has(JSON.stringify([accountId, mailbox, uidValidity, uid])) && !terms.every((term) => text.includes(term))) return [];
    return [{ accountId, mailbox, uidValidity, specialUse: row.special_use == null ? null : String(row.special_use),
      message: body && !message.preview ? { ...message, preview: body.slice(0, 240) } : message }];
  });
}
