import { placeholdersFor } from './batch-helpers';
import type { Engine } from './engine';

const BATCH_SIZE = 100;
const START_DELAY_MS = 1_000;
const BATCH_DELAY_MS = 40;

/**
 * FTS5 expression for messages that may contain every term, or null when no
 * term is long enough for a trigram. The index stores no positions, so a hit
 * holds each trigram somewhere in the message, not necessarily the term.
 */
export function messageSearchExpression(terms: readonly string[]): string | null {
  const trigrams = new Set<string>();
  for (const term of terms) {
    const characters = [...term];
    for (let i = 0; i + 3 <= characters.length; i += 1) trigrams.add(characters.slice(i, i + 3).join(''));
  }
  if (!trigrams.size) return null;
  return [...trigrams].map((trigram) => `"${trigram.replaceAll('"', '""')}"`).join(' AND ');
}

/** Index one batch of pending messages. Returns how many were handled. */
export function indexPendingMessages(engine: Pick<Engine, 'transaction'>, limit = BATCH_SIZE): Promise<number> {
  return engine.transaction(async (tx) => {
    const pending: Array<{ message_id: number }> = await tx.all(
      'SELECT message_id FROM message_search_pending ORDER BY message_id DESC LIMIT ?', [limit],
    );
    if (!pending.length) return 0;
    const ids = pending.map(({ message_id: id }) => id);
    const slots = placeholdersFor(ids);
    await tx.run(`DELETE FROM message_search WHERE rowid IN (${slots})`, ids);
    await tx.run(
      `INSERT INTO message_search(rowid, text)
       SELECT m.id, concat_ws(char(31), m.subject, m.from_text, m.to_text, m.preview,
         (SELECT group_concat(concat_ws(char(31), address.name, address.email), char(31))
            FROM message_addresses address WHERE address.message_id = m.id),
         (SELECT group_concat(value.value, char(31)) FROM body_values value
            LEFT JOIN body_parts part ON part.message_id = value.message_id AND part.part_id = value.part_id
           WHERE value.message_id = m.id AND coalesce(lower(part.media_type),
             CASE WHEN value.kind = 'text' THEN 'text/plain' END) = 'text/plain'))
         FROM messages m WHERE m.id IN (${slots})`,
      ids,
    );
    await tx.run(`DELETE FROM message_search_pending WHERE message_id IN (${slots})`, ids);
    return ids.length;
  });
}

/**
 * Fill the index in short transactions so reads from the UI can run between
 * them. Call `schedule` after a write; `stop` resolves once no batch is running.
 */
export function createMessageSearchIndexer(engine: Pick<Engine, 'transaction'>, onError: (error: unknown) => void = () => {}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let requested = false;
  let stopped = false;

  function schedule(delay = START_DELAY_MS) {
    if (stopped) return;
    if (running) {
      requested = true;
      return;
    }
    timer ??= setTimeout(() => {
      timer = undefined;
      running = runBatch().finally(() => {
        running = undefined;
        if (requested) {
          requested = false;
          schedule();
        }
      });
    }, delay);
  }

  async function runBatch() {
    try {
      while (!stopped && await indexPendingMessages(engine) === BATCH_SIZE) {
        await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
      }
    } catch (error) {
      onError(error);
    }
  }

  return {
    schedule,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
