import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { type Env, accessToken, mailAccounts, MAX_IMAP_ACCOUNTS } from './config';
import { canSubmitAttentionMessage, submitAttentionMessage } from './attention-submission';
import { GOOGLE_CALLBACK_PATH, GOOGLE_START_PATH, googleOAuthConfiguration } from './google-auth';
import { cancelGoogleLink, finishGoogleLink, startGoogleLink } from './google-link';
import { authorization, consumeSessionAssertion, HttpError, json, matchesToken, pairedAuthorization, readJson, sessionCookie } from './http';
import { jmap, session, type JmapAccount, type JmapStore } from './jmap';
import { isTagKeyword } from './keywords';
import {
  createImapSession, listMailboxes, MailTransportError, MOVE_ROLES,
  readMessage, readMessageAttachment, readMessageSource, searchMessages,
  type ImapBatchOperation, type ImapSearchPosition, type ImapTagPatch, type ImapWriteOperation,
  type MailAccount, type MailTransportErrorCode, type MoveAction,
} from './mail-transport';
import {
  getManagedAccount, listManagedAccounts, listManagedIds, managedAccountInput, registerManagedAccount, removeManagedAccount,
} from './managed-accounts';
import { handlePush, hasPushSubscribers } from './push';
import { senderPicture } from './sender-pictures';

export { AccountState } from './account';
export { ManagedAccounts } from './managed-accounts';
export { PushSubscriptions } from './push';

const RELAY = '/api/imap/v1';
const MAX_BATCH_ITEMS = 8;
const BATCH_BODY_BYTES = 8 * 1024 * 1024;
const BATCH_TIMEOUT = 20_000;
const STREAM_TYPE = 'application/x-ndjson';

function accountObject(env: Env, account: JmapAccount) {
  return env.MAILBOXES.getByName(account.id);
}

async function readMail<T>(read: () => Promise<{ value: T } | { error: MailTransportErrorCode }>, direct: () => Promise<T>) {
  let result: Awaited<ReturnType<typeof read>>;
  try {
    result = await read();
  } catch {
    // Mail reads can continue if the account object cannot initialize its cache.
    return direct();
  }
  if ('error' in result) throw new MailTransportError(result.error);
  return result.value;
}

function readAccountMessage(env: Env, account: MailAccount, mailbox: string, uidValidity: string, uid: number) {
  return readMail(() => accountObject(env, account).readImapMessage(account, mailbox, uidValidity, uid),
    () => readMessage(account, mailbox, uidValidity, uid));
}

async function writeAccountMessage(env: Env, account: MailAccount, mailbox: string, uidValidity: string, operation: ImapWriteOperation) {
  const { outcomes: [outcome] } = await accountObject(env, account).writeImapMessages(account, mailbox, uidValidity, [operation]);
  if ('error' in outcome) throw new MailTransportError(outcome.error);
  return json(outcome.value);
}

function makeStore(env: Env, configured: readonly MailAccount[], paired = false): JmapStore {
  const connections = new Map(configured.map((account) => [account.id, account]));
  async function open(account: JmapAccount): Promise<MailAccount> {
    const connection = connections.get(account.id) ?? (paired ? await getManagedAccount(env, account.id) : undefined);
    if (!connection) throw new HttpError(404, 'account_not_found');
    return connection;
  }
  return {
    snapshot: (account) => accountObject(env, account).refresh(account.id),
    changes: (account, type, since, max) => accountObject(env, account).changes(since, type, max),
    body: async (account, { path, uidValidity, uid }) => readAccountMessage(env, await open(account), path, uidValidity, uid),
    source: async (account, id) => {
      const message = await accountObject(env, account).message(id);
      return message ? readMessageSource(await open(account), message.path, message.uidValidity, message.uid) : null;
    },
    ...(paired ? {
      setKeywords: async (account, updates, ifInState) => {
        const connection = await open(account);
        return accountObject(env, account).setKeywords(connection, updates, ifInState).catch(() => ({ error: 'serverPartialFail' as const }));
      },
    } satisfies Pick<JmapStore, 'setKeywords'> : {}),
  };
}

function number(value: string | null, maximum: number): number {
  if (!value || !/^\d{1,10}$/.test(value)) throw new HttpError(400, 'invalid_number');
  const parsed = Number(value);
  if (parsed < 1 || parsed > maximum) throw new HttpError(400, 'invalid_number');
  return parsed;
}

function parsedSegments(path: string): string[] {
  try {
    return path.split('/').map(decodeURIComponent);
  } catch {
    throw new HttpError(400, 'invalid_path');
  }
}

function readFlagPatch(input: unknown): { seen?: boolean; flagged?: boolean } {
  if (input == null || typeof input !== 'object') throw new HttpError(400, 'invalid_flags');
  const entries = Object.entries(input);
  if (!entries.length || entries.some(([key, value]) => !['seen', 'flagged'].includes(key) || typeof value !== 'boolean')) {
    throw new HttpError(400, 'invalid_flags');
  }
  return Object.fromEntries(entries);
}

function isCustomLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && value.trim().length > 0
    && !/^\\|^inbox$|^\[(?:gmail|googlemail)\](?:\/|$)/i.test(value) && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function readTagPatch(input: unknown): ImapTagPatch {
  const patch: ImapTagPatch = { add: [], remove: [], addLabels: [], removeLabels: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid_tags');
  for (const [operation, values] of Object.entries(input)) {
    const labels = operation === 'addLabels' || operation === 'removeLabels';
    if ((!labels && operation !== 'add' && operation !== 'remove') || !Array.isArray(values)
      || values.length > 64 || !values.every(labels ? isCustomLabel : isTagKeyword)) {
      throw new HttpError(400, 'invalid_tags');
    }
    patch[operation] = [...new Set(values)];
  }
  const removedKeywords = new Set(patch.remove.map((keyword) => keyword.toLowerCase()));
  const removedLabels = new Set(patch.removeLabels);
  if ((!patch.add.length && !patch.remove.length && !patch.addLabels.length && !patch.removeLabels.length)
    || patch.add.some((keyword) => removedKeywords.has(keyword.toLowerCase()))
    || patch.addLabels.some((label) => removedLabels.has(label))) {
    throw new HttpError(400, 'invalid_tags');
  }
  return patch;
}

function messagePatch(uid: number, input: unknown): Extract<ImapBatchOperation, { type: 'flags' | 'tags' }> {
  if (input && typeof input === 'object' && Object.hasOwn(input, 'tags')) {
    if (Object.keys(input).length !== 1) throw new HttpError(400, 'invalid_tags');
    return { uid, type: 'tags', tags: readTagPatch((input as { tags: unknown }).tags) };
  }
  return { uid, type: 'flags', flags: readFlagPatch(input) };
}

function requestedMailbox(params: URLSearchParams) {
  const value = params.get('mailbox') ?? 'INBOX';
  if (!value || value.length > 1024 || /[\0\r\n]/.test(value)) throw new HttpError(400, 'invalid_mailbox');
  return value.toUpperCase() === 'INBOX' ? 'INBOX' : value;
}

function readSearchPosition(cursor: unknown, binding: string): ImapSearchPosition | undefined {
  if (cursor === undefined) return;
  if (typeof cursor !== 'string' || cursor.length > 12_288 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new HttpError(400, 'invalid_search_cursor');
  }
  try {
    const position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (position?.binding === binding && typeof position.mailbox === 'string'
      && position.mailbox.length > 0 && position.mailbox.length <= 1024 && !/[\0\r\n]/.test(position.mailbox)
      && (position.beforeUid === undefined
        ? position.uidValidity === undefined
        : Number.isInteger(position.beforeUid) && position.beforeUid > 1 && position.beforeUid <= 0xffffffff
          && typeof position.uidValidity === 'string' && /^[1-9]\d{0,9}$/.test(position.uidValidity)
          && Number(position.uidValidity) <= 0xffffffff)) {
      const { mailbox, uidValidity, beforeUid, incomplete } = position;
      return { mailbox, uidValidity, beforeUid, incomplete: incomplete === true };
    }
  } catch {
    // Invalid cursor payload.
  }
  throw new HttpError(400, 'invalid_search_cursor');
}

// Sends each value as one line of JSON as soon as it is available.
function streamResponse(run: (send: (value: unknown) => void) => Promise<void>, onCancel?: () => void): Response {
  const encoder = new TextEncoder();
  let ended = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (value: unknown) => {
        if (!ended) controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      };
      void run(send).then(() => {
        if (!ended) controller.close();
        ended = true;
      }, (error) => {
        if (!ended) controller.error(error);
        ended = true;
      });
    },
    cancel() {
      ended = true;
      onCancel?.();
    },
  });
  return new Response(body, { headers: {
    'Cache-Control': 'no-store, no-transform', 'Content-Type': STREAM_TYPE,
    'X-Content-Type-Options': 'nosniff', Vary: 'Accept',
  } });
}

async function searchAccount(request: Request, account: MailAccount) {
  const input = await readJson(request, 16_384);
  const query = typeof input?.query === 'string' ? input.query.trim() : '';
  if (!query || query.length > 512 || /[\p{Cc}\p{Cs}]/u.test(query)) throw new HttpError(400, 'invalid_search_query');
  const limit: number = input.limit === undefined ? 50 : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'invalid_number');
  const binding = createHash('sha256').update(JSON.stringify([account.id, query])).digest('base64url');
  const position = readSearchPosition(input.cursor, binding);
  const pageEnd = ({ next, incomplete }: Awaited<ReturnType<typeof searchMessages>>) => ({
    ...(incomplete ? { incomplete } : {}),
    ...(next ? { nextCursor: Buffer.from(JSON.stringify({ ...next, binding })).toString('base64url') } : {}),
  });
  if (request.headers.get('Accept') !== STREAM_TYPE) {
    const page = await searchMessages(account, query, limit, position);
    return json({ hits: page.hits, ...pageEnd(page) }, 200, { Vary: 'Accept' });
  }

  const canceled = new AbortController();
  return streamResponse(async (send) => {
    try {
      const page = await searchMessages(account, query, limit, position, {
        onHits: (hits) => send({ hits }), signal: canceled.signal,
      });
      send({ done: true, ...pageEnd(page) });
    } catch (error) {
      send(errorResult(error));
    }
  }, () => canceled.abort());
}

async function folderWindow(env: Env, account: MailAccount, managed: boolean, mailbox: string, limit: number) {
  const state = accountObject(env, account);
  const [window, cached] = await Promise.all([
    state.liveFolder(account, mailbox, limit),
    mailbox === 'INBOX' ? state.inboxPreviews().catch(() => null) : null,
  ]);
  if ('error' in window) {
    if (window.error === 'incomplete_window') throw new HttpError(503, window.error);
    throw new MailTransportError(window.error);
  }
  const messages = cached?.uidValidity === window.uidValidity
    ? window.messages.map((message) => ({ ...message, preview: cached.previews[message.uid] }))
    : window.messages;
  return { ...window, messages, canSend: Boolean(env.MANAGED_ACCOUNTS) && managed && canSubmitAttentionMessage(account) };
}

function managedAuthorized(request: Request, url: URL, env: Env): boolean {
  const origin = request.headers.get('Origin');
  return url.origin === env.PUBLIC_ORIGIN && (!origin || origin === env.PUBLIC_ORIGIN) && pairedAuthorization(request, env);
}

type BatchItem = { id: string; index: number } & (
  { kind: 'mailboxes' } | { kind: 'window'; mailbox: string; limit: number }
  | { kind: 'message'; mailbox: string; uidValidity: string; operation: ImapBatchOperation }
);
type BatchResult = { status: number; body: unknown };

function parseBatchItem(input: unknown, index: number, paired: boolean): BatchItem {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['path', 'method', 'body'].includes(key))) throw new HttpError(400, 'invalid_batch_item');
  const { method, path, body } = input as { method?: unknown; path?: unknown; body?: unknown };
  if (method !== 'GET' && method !== 'PATCH' && method !== 'POST') throw new HttpError(400, 'invalid_batch_item');
  if (method !== 'GET' && !paired) throw new HttpError(401, 'unauthorized');
  if (method !== 'PATCH' && body !== undefined) throw new HttpError(400, 'invalid_batch_item');
  if (typeof path !== 'string' || !path.startsWith('/accounts/') || path.length > 16_384 || /[\\#\x00-\x20\x7f]/.test(path)) {
    throw new HttpError(400, 'invalid_batch_path');
  }
  const queryStart = path.indexOf('?');
  const segments = parsedSegments(queryStart < 0 ? path : path.slice(0, queryStart));
  const [, , id, resource, uid, action] = segments;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id ?? '')) throw new HttpError(400, 'invalid_batch_path');
  const params = new URLSearchParams(queryStart < 0 ? '' : path.slice(queryStart + 1));
  const base = { id, index };
  if (resource === 'mailboxes' && segments.length === 4 && method === 'GET' && params.size === 0) return { ...base, kind: 'mailboxes' };
  if (resource !== 'messages') throw new HttpError(400, 'invalid_batch_path');
  const isWindow = segments.length === 4 && method === 'GET';
  const isMessage = segments.length === 5 && (method === 'GET' || method === 'PATCH');
  const isMove = segments.length === 6 && method === 'POST' && Object.hasOwn(MOVE_ROLES, action);
  if (!(isWindow || isMessage || isMove)) throw new HttpError(400, 'invalid_batch_path');
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length || keys.some((key) => key !== 'mailbox' && key !== (isWindow ? 'limit' : 'uidValidity'))) {
    throw new HttpError(400, 'invalid_batch_path');
  }
  const mailbox = requestedMailbox(params);
  if (isWindow) return { ...base, kind: 'window', mailbox, limit: number(params.get('limit') ?? '50', 100) };
  const messageUid = number(uid, 0xffffffff);
  const uidValidity = String(number(params.get('uidValidity'), 0xffffffff));
  const operation = method === 'PATCH' ? messagePatch(messageUid, body)
    : method === 'GET' ? { uid: messageUid, type: 'read' as const }
      : { uid: messageUid, type: 'move' as const, role: action as MoveAction };
  return { ...base, kind: 'message', mailbox, uidValidity, operation };
}

async function batchRead<T>(task: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new MailTransportError('mail_timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new MailTransportError('mail_timeout')), remaining);
    });
    return await Promise.race([timeout, task()]);
  } finally {
    clearTimeout(timer);
  }
}

async function relayBatch(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const paired = pairedAuthorization(request, env);
  if (!paired && !authorization(request, env)) throw new HttpError(401, 'unauthorized');
  const input: { requests?: unknown } = await readJson(request);
  if (!input || typeof input !== 'object' || Object.keys(input).some((key) => key !== 'requests')
    || !Array.isArray(input.requests) || !input.requests.length) throw new HttpError(400, 'invalid_batch');
  if (input.requests.length > MAX_BATCH_ITEMS) throw new HttpError(413, 'batch_too_large');

  const results: BatchResult[] = new Array(input.requests.length);
  const byAccount = new Map<string, BatchItem[]>();
  for (const [index, entry] of input.requests.entries()) {
    try {
      const item = parseBatchItem(entry, index, paired);
      const queue = byAccount.get(item.id) ?? [];
      queue.push(item);
      byAccount.set(item.id, queue);
    } catch (error) {
      results[index] = errorResult(error);
    }
  }
  const configured = mailAccounts(env);
  const managed = managedAuthorized(request, url, env);
  const deadline = Date.now() + BATCH_TIMEOUT;
  const budget = { bodyBytes: BATCH_BODY_BYTES };
  const queues = byAccount.values();

  type Report = (index: number, result: BatchResult) => void;
  async function execute(report: Report) {
    for (const queue of queues) {
      const id = queue[0].id;
      let account: MailAccount;
      try {
        const connected = configured.find((entry) => entry.id === id)
          ?? (managed ? await batchRead(() => getManagedAccount(env, id), deadline) : undefined);
        if (!connected) throw new HttpError(404, 'account_not_found');
        account = connected;
      } catch (error) {
        const result = errorResult(error);
        for (const { index } of queue) report(index, result);
        continue;
      }
      const session = createImapSession(account);
      try {
        const deferredWrites = new Map<string, number[]>();
        for (let position = 0; position < queue.length;) {
          const item = queue[position];
          let end = position + 1;
          try {
            if (item.kind === 'message') {
              const read = item.operation.type === 'read';
              const operations = [item.operation];
              let next = queue[end];
              while (next?.kind === 'message' && next.mailbox === item.mailbox && next.uidValidity === item.uidValidity
                && (next.operation.type === 'read') === read) {
                operations.push(next.operation);
                next = queue[++end];
              }
              const remaining = deadline - Date.now();
              if (remaining <= 0) throw new MailTransportError('mail_timeout');
              const reportOutcome = (offset: number, outcome: Awaited<ReturnType<typeof session.runMessageBatch>>[number]) => {
                report(queue[position + offset].index, 'error' in outcome
                  ? errorResult(new MailTransportError(outcome.error)) : { status: 200, body: outcome.value });
              };
              if (read) {
                const outcomes = await session.runMessageBatch(item.mailbox, item.uidValidity, operations, budget, remaining,
                  undefined, reportOutcome);
                outcomes.forEach((outcome, offset) => reportOutcome(offset, outcome));
              } else {
                session.close();
                const location = JSON.stringify([item.mailbox, item.uidValidity]);
                const writes = operations.filter((operation) => operation.type !== 'read');
                const priorFailures = deferredWrites.get(location) ?? [];
                const { outcomes, blocked } = await accountObject(env, account).writeImapMessages(
                  account, item.mailbox, item.uidValidity, writes, remaining, priorFailures,
                ).catch((error) => {
                  // An interrupted RPC can leave an IMAP write applied without an acknowledgment.
                  deferredWrites.set(location, [...new Set([...priorFailures, ...writes.map(({ uid }) => uid)])]);
                  throw error;
                });
                deferredWrites.set(location, blocked);
                outcomes.forEach((outcome, offset) => reportOutcome(offset, outcome));
              }
            } else {
              session.close();
              const body = item.kind === 'mailboxes'
                ? await batchRead(async () => ({ mailboxes: await listMailboxes(account, deadline - Date.now()) }), deadline)
                : await batchRead(() => folderWindow(env, account, managed, item.mailbox, item.limit), deadline);
              report(item.index, { status: 200, body });
            }
          } catch (error) {
            const result = errorResult(error);
            for (let pending = position; pending < end; pending += 1) report(queue[pending].index, result);
          }
          position = end;
        }
      } finally {
        session.close();
      }
    }
  }

  function executeBatch(report: Report) {
    // Each folder-window group can open two Durable Object calls concurrently.
    return Promise.all([execute(report), execute(report)]);
  }

  if (request.headers.get('Accept') !== STREAM_TYPE) {
    await executeBatch((index, result) => { results[index] ??= result; });
    return json({ responses: results }, 200, { Vary: 'Accept' });
  }

  const emitted = new Set<number>();
  return streamResponse(async (send) => {
    function report(index: number, result: BatchResult) {
      if (emitted.has(index)) return;
      send({ index, ...result });
      emitted.add(index);
    }
    results.forEach((result, index) => report(index, result));
    await executeBatch(report);
  });
}

async function relay(request: Request, url: URL, env: Env): Promise<Response> {
  const parts = parsedSegments(url.pathname.slice(RELAY.length + 1));
  if (parts.length === 1 && parts[0] === 'health' && request.method === 'GET') {
    return json({ status: 'ok', service: 'stormbox-jmap-imap' });
  }
  const secret = accessToken(env);
  if (!secret && !env.RELAY_SESSION_KEY) throw new HttpError(503, 'gateway_not_configured');
  if (parts.length === 1 && parts[0] === 'batch') return relayBatch(request, url, env);
  if (url.pathname === GOOGLE_CALLBACK_PATH && request.method === 'GET') {
    const configured = mailAccounts(env);
    return finishGoogleLink(request, url, env, configured, MAX_IMAP_ACCOUNTS - configured.length);
  }
  if (url.pathname === GOOGLE_START_PATH && request.method === 'POST') {
    if (!googleOAuthConfiguration(env)) throw new HttpError(404, 'google_oauth_unavailable');
    if (!managedAuthorized(request, url, env)) throw new HttpError(401, 'unauthorized');
    return startGoogleLink(request, env);
  }
  if (parts.length === 1 && parts[0] === 'session') {
    if (request.headers.get('Origin') !== env.PUBLIC_ORIGIN) throw new HttpError(403, 'invalid_origin');
    if (request.method === 'DELETE') {
      const headers = new Headers({ 'Set-Cookie': sessionCookie(env, false) });
      await cancelGoogleLink(request, env, headers).catch(() => {});
      return json(null, 204, headers);
    }
    if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    const input = await readJson(request, 4096);
    const paired = env.RELAY_SESSION_KEY
      ? url.origin === env.PUBLIC_ORIGIN && await consumeSessionAssertion(input?.assertion, env)
      : matchesToken(input?.accessToken, secret);
    if (!paired) throw new HttpError(401, 'unauthorized');
    return json(null, 204, { 'Set-Cookie': sessionCookie(env, true) });
  }
  const authorized = request.method === 'GET'
    ? authorization(request, env, true)
    : pairedAuthorization(request, env);
  if (!authorized) throw new HttpError(401, 'unauthorized');
  if (parts.length === 2 && parts[0] === 'sender-pictures' && request.method === 'GET') {
    return senderPicture(parts[1], url.searchParams.get('domain'));
  }
  const accounts = mailAccounts(env);
  const [resource, id, subresource, uid] = parts;
  if (resource !== 'accounts') throw new HttpError(404, 'not_found');
  const managed = managedAuthorized(request, url, env);
  if (parts.length === 1 && request.method === 'GET') {
    const configured = accounts.map(({ id, email, name }) => ({ id, email, name: name ?? email }));
    return json({
      accounts: [...configured, ...(managed ? await listManagedAccounts(env) : [])],
      ...(managed && googleOAuthConfiguration(env) ? { googleOAuth: true } : {}),
    });
  }
  if (parts.length === 1 && request.method === 'POST') {
    if (!managed) throw new HttpError(401, 'unauthorized');
    const input = managedAccountInput(await readJson(request, 4096));
    if (accounts.some(({ email }) => email.toLowerCase() === input.email.toLowerCase())) {
      throw new HttpError(409, 'account_exists');
    }
    const account = await registerManagedAccount(env, input, MAX_IMAP_ACCOUNTS - accounts.length);
    if (await hasPushSubscribers(env).catch(() => false)) {
      await env.MAILBOXES.getByName(account.id).watch(60).catch(() => {});
    }
    return json(account);
  }
  if (!id) throw new HttpError(405, 'method_not_allowed');
  const configured = accounts.find((entry) => entry.id === id);
  if (parts.length === 2 && request.method === 'DELETE') {
    if (!managed) throw new HttpError(401, 'unauthorized');
    if (configured) throw new HttpError(409, 'account_not_managed');
    if (!await removeManagedAccount(env, id)) throw new HttpError(404, 'account_not_found');
    await env.MAILBOXES.getByName(id).forgetManagedMailbox().catch(() => {});
    return json(null, 204);
  }
  const account = configured ?? (managed ? await getManagedAccount(env, id) : undefined);
  if (!account) throw new HttpError(404, 'account_not_found');
  if (parts.length === 3 && subresource === 'search') {
    if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    return searchAccount(request, account);
  }
  if (parts.length === 3 && subresource === 'send' && request.method === 'POST') {
    if (!managed) throw new HttpError(401, 'unauthorized');
    return submitAttentionMessage(request, account, env);
  }
  if (parts.length === 3 && subresource === 'mailboxes' && request.method === 'GET') {
    return json({ mailboxes: await listMailboxes(account) });
  }
  if (subresource !== 'messages') throw new HttpError(404, 'not_found');
  const mailbox = requestedMailbox(url.searchParams);
  if (parts.length === 3 && request.method === 'GET') {
    return json(await folderWindow(env, account, managed, mailbox, number(url.searchParams.get('limit') ?? '50', 100)));
  }
  const action = parts.length === 5 && Object.hasOwn(MOVE_ROLES, parts[4]) ? parts[4] as MoveAction : null;
  const attachmentPart = parts.length === 6 && parts[4] === 'attachments' && /^\d+(?:\.\d+){0,31}$/.test(parts[5]) && parts[5].length <= 128
    ? parts[5] : undefined;
  if (parts.length !== 4 && !action && !attachmentPart) {
    throw new HttpError(404, 'not_found');
  }
  const uidValidity = String(number(url.searchParams.get('uidValidity'), 0xffffffff));
  const messageUid = number(uid, 0xffffffff);
  if (attachmentPart && request.method === 'GET') {
    const { content } = await readMail(
      () => accountObject(env, account).readImapAttachment(account, mailbox, uidValidity, messageUid, attachmentPart),
      () => readMessageAttachment(account, mailbox, uidValidity, messageUid, attachmentPart),
    );
    return new Response(content, { headers: {
      'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (parts.length === 4 && request.method === 'GET') {
    return json(await readAccountMessage(env, account, mailbox, uidValidity, messageUid));
  }
  if (parts.length === 4 && request.method === 'PATCH') {
    const patch = messagePatch(messageUid, await readJson(request, 65_536));
    return writeAccountMessage(env, account, mailbox, uidValidity, patch);
  }
  if (action && request.method === 'POST') {
    return writeAccountMessage(env, account, mailbox, uidValidity, { uid: messageUid, type: 'move', role: action });
  }
  throw new HttpError(405, 'method_not_allowed');
}

function eventSource(request: Request, accounts: readonly JmapAccount[], store: JmapStore): Response {
  let stop: () => void = () => {};
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const known = new Map<string, string>();
      const closeAfter = new URL(request.url).searchParams.get('closeafter') === 'state';
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      stop = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timeout);
        request.signal.removeEventListener('abort', stop);
        try { controller.close(); } catch { /* stream already cancelled */ }
      };
      request.signal.addEventListener('abort', stop, { once: true });
      const emit = (text: string) => { if (!closed) controller.enqueue(encoder.encode(text)); };
      const poll = async () => {
        const changed: Record<string, Record<string, string>> = Object.create(null);
        for (const account of accounts) {
          if (closed) return;
          try {
            const { state } = await store.snapshot(account);
            if (known.get(account.id) !== state) {
              known.set(account.id, state);
              changed[account.id] = { Email: state, Mailbox: state, Thread: state };
            }
          } catch { /* a later poll can retry transient upstream errors */ }
        }
        if (Object.keys(changed).length) {
          emit(`event: state\ndata: ${JSON.stringify({ '@type': 'StateChange', changed })}\n\n`);
          if (closeAfter) { stop(); return; }
        } else {
          emit(': keepalive\n\n');
        }
        if (!closed) timeout = setTimeout(() => { void poll(); }, 30_000);
      };
      emit(': connected\n\n');
      void poll();
    },
    cancel() { stop(); },
  });
  return new Response(readable, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
  } });
}

async function generic(request: Request, url: URL, env: Env): Promise<Response> {
  if (!accessToken(env)) throw new HttpError(503, 'gateway_not_configured');
  if (!authorization(request, env)) return json({ error: 'unauthorized' }, 401, {
    'WWW-Authenticate': 'Bearer realm="Stormbox gateway"',
  });
  const accounts = mailAccounts(env);
  return serveJmap(request, url, accounts, makeStore(env, accounts));
}

async function pairedJmap(request: Request, url: URL, env: Env): Promise<Response> {
  if (!managedAuthorized(request, url, env)
    || (request.method === 'POST' && request.headers.get('Origin') !== env.PUBLIC_ORIGIN)) throw new HttpError(401, 'unauthorized');
  const configured = mailAccounts(env);
  const accounts = [...configured, ...await listManagedAccounts(env)];
  return serveJmap(request, url, accounts, makeStore(env, configured, true), RELAY);
}

async function serveJmap(request: Request, url: URL, accounts: readonly JmapAccount[], store: JmapStore, prefix = ''): Promise<Response> {
  const path = url.pathname.slice(prefix.length);
  if ((path === '/.well-known/jmap' || path === '/jmap/session') && request.method === 'GET') {
    return json(session(`${url.origin}${prefix}`, accounts, Boolean(store.setKeywords)));
  }
  if (path === '/jmap' && request.method === 'POST') return jmap(request, accounts, store);
  if (path === '/jmap/eventsource' && request.method === 'GET') return eventSource(request, accounts, store);
  if (path.startsWith('/jmap/download/') && request.method === 'GET') {
    const [accountId, id] = parsedSegments(path.slice('/jmap/download/'.length));
    const account = accounts.find(({ id }) => id === accountId);
    if (!account) throw new HttpError(404, 'account_not_found');
    const source = await store.source(account, id);
    if (!source) throw new HttpError(404, 'message_not_found');
    return new Response(source.slice().buffer, { headers: {
      'Cache-Control': 'no-store', 'Content-Type': 'message/rfc822',
      'Content-Disposition': 'attachment; filename="message.eml"', 'X-Content-Type-Options': 'nosniff',
    } });
  }
  throw new HttpError(404, 'not_found');
}

function addCors(request: Request, response: Response, env: Env): Response {
  const origin = request.headers.get('Origin');
  if (origin !== env.PUBLIC_ORIGIN) return response;
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.append('Vary', 'Origin');
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Headers', 'authorization, content-type');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  return new Response(response.body, { status: response.status, headers });
}

function errorResult(error: unknown): BatchResult {
  if (error instanceof HttpError) return { status: error.status, body: { error: error.code } };
  if (error instanceof MailTransportError) {
    const body = { error: error.code };
    switch (error.code) {
      case 'mailbox_changed': return { status: 409, body };
      case 'message_not_found': return { status: 404, body };
      case 'message_too_large':
      case 'batch_body_limit': return { status: 413, body };
      case 'mail_timeout': return { status: 504, body };
      case 'same_mailbox':
      case 'move_not_supported':
      case 'archive_not_configured':
      case 'archive_requires_inbox':
      case 'archive_rejected':
      case 'junk_not_configured':
      case 'labels_not_supported':
      case 'trash_not_configured': return { status: 422, body };
      default: return { status: 502, body };
    }
  }
  return { status: 502, body: { error: 'gateway_unavailable' } };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === `${RELAY}/jmap` || url.pathname.startsWith(`${RELAY}/jmap/`)) return await pairedJmap(request, url, env);
      if (url.pathname.startsWith(`${RELAY}/`)) return await relay(request, url, env);
      if (url.pathname.startsWith('/api/push/')) {
        const paired = env.RELAY_SESSION_KEY
          ? managedAuthorized(request, url, env)
          : authorization(request, env, true);
        const response = await handlePush(request, env, paired);
        if (paired && response.ok && request.method === 'POST') {
          const configuredIds = mailAccounts(env).map(({ id }) => id);
          const managedIds = managedAuthorized(request, url, env) ? await listManagedIds(env) : [];
          await Promise.all([...configuredIds, ...managedIds].map((id) => env.MAILBOXES.getByName(id).watch(60)));
        }
        return response;
      }
      if (url.pathname === '/.well-known/jmap' || url.pathname === '/jmap' || url.pathname.startsWith('/jmap/')) {
        const response = request.method === 'OPTIONS' ? json(null, 204) : await generic(request, url, env);
        return addCors(request, response, env);
      }
      return json({ error: 'not_found' }, 404);
    } catch (error) {
      const { body, status } = errorResult(error);
      const response = json(body, status);
      return url.pathname.startsWith('/api/') ? response : addCors(request, response, env);
    }
  },
} satisfies ExportedHandler<Env>;
