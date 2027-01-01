import { JMAP_SERVER_URL } from '../../../defines';
import { browserRelayAssertion, browserSessionEnabled } from '../../../services/browser-session';
import type { BodyAttachmentRow } from '../../../types/db';
import type { ParsedAddress } from '../../../utils/address-parse';

const API_ROOT = '/api/imap/v1';
const BATCH_LIMIT = 8;
const BATCH_WAIT_MS = 8;
const STREAM_TYPE = 'application/x-ndjson';

type BatchLane = 'mailboxes' | 'bodies' | 'writes' | 'prefetch';
type DispatchMode = 'batch' | 'direct';
type BatchRequest = { method: 'GET' | 'PATCH' | 'POST'; path: string; body?: unknown };
type BatchResponse = { status: number; body: unknown };
type BatchItem = {
  request: BatchRequest;
  resolve: (body: unknown) => void;
  reject: (error: unknown) => void;
  onDispatch?: (mode: DispatchMode) => void;
};
type BatchQueue = { items: BatchItem[]; timer: ReturnType<typeof setTimeout> };

export interface RelayAccount {
  id: string;
  email: string;
  name: string;
  managed?: boolean;
  host?: string;
  port?: number;
  mode?: 'tls' | 'starttls';
  user?: string;
  auth?: 'google-oauth';
}

export interface RelayAccountSettings {
  accounts: RelayAccount[];
  googleOAuth?: boolean;
}

export const GOOGLE_IMAP_RESULTS = ['connected', 'cancelled', 'blocked', 'account_mismatch', 'failed'] as const;
export const GOOGLE_IMAP_RETURN_SPACE = 'stormbox.google-imap-return-space';
export type GoogleImapResult = typeof GOOGLE_IMAP_RESULTS[number];

export interface RelayAccountInput {
  email: string;
  password: string;
  name?: string;
  host?: string;
  port?: number;
  mode?: 'tls' | 'starttls';
  user?: string;
}

interface MailAddress {
  name: string;
  address: string;
}

export interface RelayMessage {
  uid: number;
  messageId: string | null;
  references: string[];
  inReplyTo: string | null;
  subject: string;
  preview?: string;
  from: MailAddress[];
  to: MailAddress[];
  cc?: MailAddress[];
  replyTo?: MailAddress[];
  keywords?: string[];
  labels?: string[];
  gmailLabels?: boolean;
  receivedAt: string;
  seen: boolean;
  flagged: boolean;
  hasAttachments?: boolean;
}

export interface RelayFolder {
  path: string;
  name: string;
  specialUse: string | null;
  delimiter: string | null;
}

export interface RelayWindow {
  mailbox: string;
  uidValidity: string;
  canSend?: boolean;
  total?: number;
  complete?: boolean;
  minUid?: number | null;
  messages: RelayMessage[];
}

export interface ImapSearchHit {
  mailbox: string;
  uidValidity: string;
  specialUse?: string | null;
  message: RelayMessage;
}

export interface ImapSearchPage {
  hits: ImapSearchHit[];
  nextCursor?: string;
  incomplete?: boolean;
}

export interface RelayMessageBody {
  text: string;
  html: string | null;
  attachments?: BodyAttachmentRow[];
}

type WireAttachment = {
  partId: string;
  name: string | null;
  type: string;
  size: number | null;
  disposition: string | null;
  cid: string | null;
  charset: string | null;
};

export interface ImapMessageLocation {
  accountId: string;
  mailbox: string;
  uidValidity: string;
  uid: number;
}

export type ImapAttentionAction =
  | { type: 'star'; value: boolean }
  | { type: 'seen'; value: boolean }
  | { type: 'trash' }
  | { type: 'archive' }
  | { type: 'junk' }
  | { type: 'tags'; tags: ImapTagPatch };

export interface ImapTagPatch {
  add?: string[];
  remove?: string[];
  addLabels?: string[];
  removeLabels?: string[];
}

export interface AttentionImapDraft {
  requestId: string;
  to: ParsedAddress[];
  cc: ParsedAddress[];
  bcc: ParsedAddress[];
  subject: string;
  textBody: string;
  htmlBody: string;
  inReplyTo: string[];
  references: string[];
}

export interface AttentionImapSendResult {
  rejected?: number;
}

export class AttentionRelayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function isTransientImapError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = 'status' in error ? error.status : undefined;
  return typeof status === 'number'
    ? status === 408 || status === 429 || status >= 500
    : ['TypeError', 'TimeoutError', 'AbortError', 'NetworkError'].includes(error.name);
}

function messagePath(location: ImapMessageLocation, suffix = '') {
  const { accountId, mailbox, uidValidity, uid } = location;
  return `/accounts/${encodeURIComponent(accountId)}/messages/${uid}${suffix}?${new URLSearchParams({ mailbox, uidValidity })}`;
}

function errorCode(payload: unknown): string | undefined {
  if (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') return payload.error;
  return undefined;
}

function isBatchResponse(item: unknown): item is BatchResponse {
  return Boolean(item && typeof item === 'object' && 'status' in item && typeof item.status === 'number'
    && Number.isInteger(item.status) && item.status >= 200 && item.status <= 599 && Object.hasOwn(item, 'body'));
}

async function readJsonLines(body: ReadableStream<Uint8Array>, receive: (value: unknown) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let partial = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (partial + decoder.decode(value, { stream: true })).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) receive(JSON.parse(line));
    }
    if (partial || decoder.decode()) throw new Error('The mail relay did not finish its response.');
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function streamedBody(response: Response) {
  return response.headers.get('Content-Type')?.split(';', 1)[0] === STREAM_TYPE ? response.body : null;
}

async function readBatchStream(body: ReadableStream<Uint8Array>, size: number,
  report: (item: BatchResponse, index: number) => void, rejectMissing: (index: number, error: unknown) => void,
) {
  const received = new Set<number>();
  try {
    await readJsonLines(body, (item) => {
      if (!isBatchResponse(item) || !('index' in item) || typeof item.index !== 'number' || !Number.isInteger(item.index)
        || item.index < 0 || item.index >= size || received.has(item.index)) {
        throw new Error('The mail relay returned an invalid batch response.');
      }
      report(item, item.index);
      received.add(item.index);
    });
    if (received.size !== size) throw new Error('The mail relay did not finish the batch response.');
  } catch (error) {
    for (let index = 0; index < size; index += 1) {
      if (!received.has(index)) rejectMissing(index, error);
    }
  }
}

export class AttentionRelay {
  private browserPairing?: Promise<void>;
  private readonly queues = new Map<string, BatchQueue>();
  private batchUnavailable = false;

  constructor(private readonly fetcher: typeof globalThis.fetch) {}

  async pair(accessToken?: string) {
    if (accessToken === undefined) {
      if (!browserSessionEnabled(JMAP_SERVER_URL)) throw new Error('Enter the mail relay pairing token.');
      this.browserPairing ??= this.pairBrowser().finally(() => { this.browserPairing = undefined; });
      return this.browserPairing;
    }
    await this.startSession({ accessToken });
  }

  private async pairBrowser() {
    await this.startSession({ assertion: await browserRelayAssertion(this.fetcher) });
  }

  private async startSession(proof: { accessToken: string } | { assertion: string }) {
    await this.request('/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proof),
    });
  }

  async disconnect() {
    await this.request('/session', { method: 'DELETE' });
  }

  async accounts(): Promise<RelayAccount[]> {
    return (await this.accountSettings()).accounts;
  }

  accountSettings(): Promise<RelayAccountSettings> {
    return this.json('/accounts');
  }

  async startGoogleOAuth(accountId?: string): Promise<string> {
    const response = await this.request('/oauth/google/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId }),
    });
    const { url } = await response.json();
    if (typeof url !== 'string') throw new Error('The relay did not return a Google sign-in URL.');
    const authorization = URL.parse(url);
    if (authorization?.origin !== 'https://accounts.google.com' || authorization.pathname !== '/o/oauth2/v2/auth'
      || authorization.username || authorization.password) {
      throw new Error('The relay returned an unexpected Google sign-in URL.');
    }
    return authorization.href;
  }

  /** The sender's published picture, or null when no provider has one. */
  async senderPicture(hash: string, domain: string): Promise<Blob | null> {
    const response = await this.request(`/sender-pictures/${hash}?${new URLSearchParams({ domain })}`);
    return response.status === 204 ? null : response.blob();
  }

  async saveAccount(account: RelayAccountInput): Promise<RelayAccount> {
    const response = await this.request('/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(account),
    });
    return response.json();
  }

  async removeAccount(id: string): Promise<void> {
    await this.request(`/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  inbox(accountId: string): Promise<RelayWindow> {
    return this.folder(accountId, 'INBOX');
  }

  async folders(accountId: string): Promise<RelayFolder[]> {
    const { mailboxes } = await this.batchedJson<{ mailboxes: RelayFolder[] }>('mailboxes', accountId, {
      method: 'GET', path: `/accounts/${encodeURIComponent(accountId)}/mailboxes`,
    });
    if (!Array.isArray(mailboxes)) throw new Error('The mail relay did not return a folder list.');
    return mailboxes;
  }

  async folder(accountId: string, mailbox: string, limit = 50): Promise<RelayWindow> {
    const query = new URLSearchParams({ mailbox, limit: String(limit) });
    const window = await this.batchedJson<RelayWindow>('mailboxes', accountId, {
      method: 'GET', path: `/accounts/${encodeURIComponent(accountId)}/messages?${query}`,
    });
    if (window.complete === false && window.minUid === null) {
      throw new AttentionRelayError(503, 'incomplete_window', 'The folder changed during sync. Try refreshing again.');
    }
    return window;
  }

  async search(accountId: string, query: string, cursor?: string, signal?: AbortSignal,
    onHits?: (hits: ImapSearchHit[]) => void): Promise<ImapSearchPage> {
    const response = await this.request(`/accounts/${encodeURIComponent(accountId)}/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: STREAM_TYPE },
      body: JSON.stringify({ query, cursor }), signal,
    });
    const stream = streamedBody(response);
    if (stream) {
      const hits: ImapSearchHit[] = [];
      let end: Omit<ImapSearchPage, 'hits'> | undefined;
      await readJsonLines(stream, (line) => {
        if (isBatchResponse(line)) throw this.relayError(line.status, errorCode(line.body));
        const part = line as { hits?: unknown; done?: unknown; nextCursor?: string; incomplete?: boolean } | null;
        if (Array.isArray(part?.hits)) {
          hits.push(...part.hits);
          onHits?.(part.hits);
        } else if (part?.done === true) {
          end = { nextCursor: part.nextCursor, incomplete: part.incomplete };
        } else throw new Error('The mail relay returned invalid search results.');
      });
      if (!end) throw new Error('The mail relay did not finish the search.');
      return { hits, ...end };
    }
    const page = await response.json();
    if (!Array.isArray(page?.hits)) throw new Error('The mail relay did not return search results.');
    return page;
  }

  async body(location: ImapMessageLocation, background = false, onDispatch?: (mode: DispatchMode) => void): Promise<RelayMessageBody> {
    const lane = background ? 'prefetch' : 'bodies';
    const body = await this.batchedJson<{ text: string; html?: string; attachments?: WireAttachment[] }>(lane, location.accountId, {
      method: 'GET', path: messagePath(location),
    }, onDispatch);
    return { text: body.text, html: body.html ?? '', ...(Array.isArray(body.attachments) ? {
      attachments: body.attachments.map(({ partId, name, type, size, disposition, cid, charset }) => ({
        part_id: partId, blob_id: partId, name, mime_type: type, size, disposition, cid, charset,
      })),
    } : {}) };
  }

  async attachment(location: ImapMessageLocation, part: string, {
    type = 'application/octet-stream', maxBytes, truncateAtMaxBytes, signal,
  }: { type?: string; maxBytes?: number; truncateAtMaxBytes?: boolean; signal?: AbortSignal } = {}) {
    const tooLarge = () => Object.assign(new Error('This attachment exceeds the download limit.'), { type: 'tooLarge' });
    const response = await this.request(messagePath(location, `/attachments/${encodeURIComponent(part)}`), { signal }).catch((error) => {
      if (error instanceof AttentionRelayError && error.code === 'message_too_large') throw tooLarge();
      throw error;
    });
    const blob = await response.blob();
    if (maxBytes != null && !truncateAtMaxBytes && blob.size > maxBytes) throw tooLarge();
    return blob.slice(0, maxBytes, type);
  }

  async mutate(location: ImapMessageLocation, action: ImapAttentionAction): Promise<
    (Pick<RelayMessage, 'seen' | 'flagged' | 'keywords' | 'labels'> & { tagsApplied?: boolean }) | null
  > {
    if (action.type === 'trash' || action.type === 'archive' || action.type === 'junk') {
      const result = await this.batchedJson<{ status: string }>('writes', location.accountId, {
        method: 'POST', path: messagePath(location, `/${action.type}`),
      });
      if (result?.status !== 'moved' && result?.status !== 'absent') {
        throw new Error('The mail relay did not confirm that the message left the inbox.');
      }
      return null;
    }
    const patch = action.type === 'tags' ? { tags: action.tags } : {
      [action.type === 'star' ? 'flagged' : 'seen']: action.value,
    };
    const result = await this.batchedJson<Pick<RelayMessage, 'uid' | 'seen' | 'flagged' | 'keywords' | 'labels'>
      & { tagsApplied?: boolean }>('writes', location.accountId, {
      method: 'PATCH', path: messagePath(location), body: patch,
    });
    if (result?.uid !== location.uid || typeof result.seen !== 'boolean' || typeof result.flagged !== 'boolean') {
      throw new Error('The mail relay did not return updated message flags.');
    }
    const flags = { seen: result.seen, flagged: result.flagged };
    if (action.type !== 'tags') return flags;
    if (!Array.isArray(result.keywords) || !Array.isArray(result.labels) || typeof result.tagsApplied !== 'boolean') {
      throw new Error('The mail relay did not return the updated tags.');
    }
    return { ...flags, keywords: result.keywords, labels: result.labels, tagsApplied: result.tagsApplied };
  }

  async submit(accountId: string, draft: AttentionImapDraft): Promise<AttentionImapSendResult> {
    const response = await this.request(`/accounts/${encodeURIComponent(accountId)}/send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
    }, 40_000);
    const result = await response.json();
    if (result.status !== 'submitted') throw new Error('The mail relay did not confirm submission.');
    return Number.isSafeInteger(result.rejected) && result.rejected > 0 ? { rejected: result.rejected } : {};
  }

  private async json<T>(path: string): Promise<T> {
    return (await this.request(path)).json();
  }

  private batchedJson<T>(lane: BatchLane, accountId: string, request: BatchRequest,
    onDispatch?: (mode: DispatchMode) => void): Promise<T> {
    if (this.batchUnavailable) {
      onDispatch?.('direct');
      return this.singleJson(request);
    }
    const key = `${lane}:${accountId}`;
    return new Promise<unknown>((resolve, reject) => {
      let queue = this.queues.get(key);
      if (!queue) {
        queue = { items: [], timer: setTimeout(() => this.flush(key, lane), BATCH_WAIT_MS) };
        this.queues.set(key, queue);
      }
      queue.items.push({ request, resolve, reject, onDispatch });
      if (queue.items.length === BATCH_LIMIT) this.flush(key, lane);
    }) as Promise<T>;
  }

  private async singleJson<T>({ method, path, body }: BatchRequest): Promise<T> {
    const init: RequestInit = method === 'GET' ? {} : { method };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    return (await this.request(path, init)).json();
  }

  private flush(key: string, lane: BatchLane) {
    const queue = this.queues.get(key);
    if (!queue) return;
    this.queues.delete(key);
    clearTimeout(queue.timer);
    void this.sendBatch(lane, queue.items).catch((error) => {
      for (const item of queue.items) item.reject(error);
    });
  }

  private async sendBatch(lane: BatchLane, items: BatchItem[]) {
    const sendOne = ({ request, resolve, reject, onDispatch }: BatchItem) => {
      onDispatch?.('direct');
      void this.singleJson(request).then(resolve, reject);
    };
    if (items.length === 1 || this.batchUnavailable) {
      items.forEach(sendOne);
      return;
    }
    for (const { onDispatch } of items) onDispatch?.('batch');
    const response = await this.rawRequest('/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: STREAM_TYPE },
      body: JSON.stringify({ requests: items.map(({ request }) => request) }),
    });
    if (!response.ok) {
      const code = errorCode(await response.json().catch(() => null));
      // Only an explicit response that the endpoint is absent guarantees
      // no write was attempted. Transport failures can have committed.
      if ((response.status === 404 && (code === undefined || code === 'not_found'))
        || (response.status === 405 && (code === undefined || code === 'method_not_allowed'))) {
        this.batchUnavailable = true;
        items.forEach(sendOne);
        return;
      }
      throw this.relayError(response.status, code);
    }
    const report = ({ status, body }: BatchResponse, index: number) => {
      const item = items[index];
      const code = errorCode(body);
      if (status >= 200 && status < 300) item.resolve(body);
      else if ((lane === 'bodies' || lane === 'prefetch') && status === 413 && code === 'batch_body_limit') sendOne(item);
      else item.reject(this.relayError(status, code));
    };
    const stream = streamedBody(response);
    if (stream) {
      await readBatchStream(stream, items.length, report, (index, error) => items[index].reject(error));
      return;
    }
    const result = await response.json() as { responses?: unknown } | null;
    if (!Array.isArray(result?.responses) || result.responses.length !== items.length || !result.responses.every(isBatchResponse)) {
      throw new Error('The mail relay returned an invalid batch response.');
    }
    result.responses.forEach(report);
  }

  private async rawRequest(path: string, init: RequestInit, timeout = 30_000) {
    const deadline = AbortSignal.timeout(timeout);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const send = () => this.fetcher(`${API_ROOT}${path}`, {
      ...init,
      credentials: 'same-origin',
      redirect: 'error',
      signal,
    });
    let response = await send();
    if (response.status === 401 && !signal.aborted && path !== '/session' && browserSessionEnabled(JMAP_SERVER_URL)) {
      await this.pair();
      response = await send();
    }
    return response;
  }

  private async request(path: string, init: RequestInit = {}, timeout = 30_000) {
    const response = await this.rawRequest(path, init, timeout);
    if (response.ok) return response;
    throw this.relayError(response.status, errorCode(await response.json().catch(() => null)));
  }

  private relayError(status: number, code?: string) {
    const messages: Record<string, string> = {
      trash_not_configured: 'This account does not have an IMAP Trash folder.',
      archive_not_configured: 'This account does not have an IMAP Archive folder.',
      archive_requires_inbox: 'Open the message from Inbox to archive it.',
      archive_rejected: 'The mail server refused to archive this message.',
      junk_not_configured: 'This account does not have an IMAP Junk folder.',
      move_not_supported: 'This mail server does not support moving messages.',
      same_mailbox: 'This message is already in the destination folder.',
      labels_not_supported: 'This mail server does not support Gmail labels.',
      tags_not_supported: 'This mailbox does not support changing tags.',
      tag_update_rejected: 'The mail server rejected the tag change.',
      invalid_tags: 'The mail server cannot use one of these tag names.',
      message_not_found: 'This message is no longer in this mailbox.',
      authentication_failed: 'The IMAP server rejected the relay credentials.',
      invalid_account: 'Check the email address, app password, and IMAP settings.',
      account_exists: 'An account already uses this email address.',
      account_limit: 'The relay has reached its account limit.',
      account_not_managed: 'This account is configured by the relay operator.',
      account_management_unavailable: 'The relay has not enabled account management.',
      invalid_imap_host: 'Enter the full public hostname of your IMAP server.',
      invalid_imap_port: 'Use TLS on port 993 or STARTTLS on port 143.',
      account_identity_changed: 'Remove this account before connecting it to a different IMAP server or username.',
      account_changed: 'The account changed while you were editing it. Reopen account management and try again.',
      mail_unavailable: 'The relay could not connect to the IMAP server. Check the hostname and TLS settings.',
      mail_timeout: 'The IMAP server took too long to respond. Try again.',
      google_oauth_unavailable: 'Google sign-in has not been configured for this mail relay.',
      google_reconnect_required: 'Reconnect this Google account in Manage IMAP accounts.',
      smtp_not_configured: 'This account does not have a sending server.',
      smtp_authentication_failed: 'The sending server rejected this account’s credentials.',
      smtp_unavailable: 'The sending server is unavailable. Try again when it reconnects.',
      invalid_submission: 'Check the message and its recipients before sending.',
      message_too_large: 'This message is too large to send.',
      request_too_large: 'This message is too large to send.',
      submission_conflict: 'An earlier send used this request. Check the account’s Sent folder before sending again.',
      submission_rejected: 'The sending server rejected the message.',
      submission_unknown: 'The relay could not confirm delivery. Check the account’s Sent folder before sending again.',
    };
    const message = (code && Object.hasOwn(messages, code) ? messages[code] : undefined)
      ?? (status === 401 ? 'Connect the mail relay to access IMAP mail.'
        : status === 409 ? 'This mailbox changed. Refresh Attention and reopen the message.'
          : status === 404 ? 'The mail relay is unavailable at this address.'
            : 'The mail relay could not complete the request.');
    return new AttentionRelayError(status, code ?? 'imap_relay_error', message);
  }
}
