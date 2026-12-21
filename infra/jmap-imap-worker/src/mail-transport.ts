import { connect } from 'cloudflare:sockets';
import { Buffer } from 'node:buffer';
import { connect as connectSmtp, CommandError, type Connect as SmtpConnect } from '@portable/smtp';
import {
  AuthenticationFailure,
  createSocketsTransport,
  ImapFlow,
  type FetchMessageObject,
  type FetchQueryObject,
  type MailboxObject,
  type MessageAddressObject,
} from 'imapflow';
import PostalMime from 'postal-mime';
import { mailSearchTerms } from '../../../src/utils/mail-search-query';
import { imapFlag, jmapKeywords, type KeywordChange, type KeywordError } from './keywords';

export interface MailConnection {
  host: string;
  port?: number;
  mode?: 'tls' | 'starttls';
  user: string;
  password: string;
}

export type ImapConnection = MailConnection | (Omit<MailConnection, 'password'> & { accessToken: string });

export interface MailAccount {
  id: string;
  email: string;
  name?: string;
  imap: ImapConnection;
  smtp?: ImapConnection;
}

export interface ImapFolder {
  path: string;
  name: string;
  specialUse: string | null;
  delimiter: string | null;
}

export interface MailAddress {
  name: string;
  address: string;
}

export interface ImapMessage {
  uid: number;
  messageId: string | null;
  references: string[];
  inReplyTo: string | null;
  subject: string;
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  replyTo: MailAddress[];
  keywords: string[];
  labels: string[];
  gmailLabels: boolean;
  receivedAt: string;
  size: number;
  seen: boolean;
  flagged: boolean;
  hasAttachments: boolean;
}

export interface ImapWindow {
  mailbox: string;
  uidValidity: string;
  messages: ImapMessage[];
  total: number;
  complete: boolean;
  minUid: number | null;
}

export interface ImapSearchPosition {
  mailbox: string;
  uidValidity?: string;
  beforeUid?: number;
  incomplete?: boolean;
}

export interface ImapSearchHit {
  mailbox: string;
  uidValidity: string;
  specialUse: string | null;
  message: ImapMessage;
}

export interface ImapMessageBody extends ImapMessage {
  mailbox: string;
  uidValidity: string;
  text: string;
  html: string;
  attachments?: ImapAttachment[];
}

type BodyPart = NonNullable<FetchMessageObject['bodyStructure']>;

interface ImapAttachment {
  partId: string;
  name: string | null;
  type: string;
  size: number | null;
  disposition: string | null;
  cid: string | null;
  charset: string | null;
}

export interface ImapTagPatch {
  add: string[];
  remove: string[];
  addLabels: string[];
  removeLabels: string[];
}

type FlagPatch = { seen?: boolean; flagged?: boolean };

export type ImapWriteOperation = { uid: number } & (
  { type: 'flags'; flags: FlagPatch } | { type: 'tags'; tags: ImapTagPatch } | { type: 'move'; role: MoveAction }
);
export type ImapBatchOperation = { uid: number; type: 'read' } | ImapWriteOperation;
export interface ImapBatchBudget { bodyBytes: number }
type ImapBatchValue = ImapMessageBody
  | { uid: number; seen: boolean; flagged: boolean; keywords?: string[]; labels?: string[]; tagsApplied?: boolean }
  | { status: 'moved' | 'absent'; destination?: string; uid?: number | null; uidValidity?: string | null };
type ImapBatchResult = { value: ImapBatchValue } | { error: MailTransportErrorCode };
type UseImapClient = <T>(task: (client: ImapFlow) => Promise<T>, timeout: number) => Promise<T>;

export interface ImapKeywordUpdate extends KeywordChange {
  uid: number;
}

export interface ImapKeywordResult {
  uid: number;
  keywords?: Record<string, true>;
  error?: KeywordError;
}

export const MOVE_ROLES = {
  archive: '\\Archive', junk: '\\Junk', trash: '\\Trash',
} as const;
export type MoveAction = keyof typeof MOVE_ROLES;

export type MailTransportErrorCode = 'authentication_failed' | 'invalid_message' | 'mailbox_changed'
  | 'mail_unavailable' | 'mail_timeout' | 'keyword_write_unknown' | 'message_not_found' | 'message_too_large' | 'batch_body_limit' | 'move_not_supported'
  | 'archive_not_configured' | 'archive_requires_inbox' | 'archive_rejected' | 'junk_not_configured' | 'labels_not_supported'
  | 'same_mailbox' | 'trash_not_configured' | 'smtp_not_configured' | 'submission_rejected' | 'submission_unknown';

export class MailTransportError extends Error {
  readonly code: MailTransportErrorCode;

  constructor(code: MailTransportErrorCode) {
    super(code);
    this.name = 'MailTransportError';
    this.code = code;
  }
}

const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;
const MAX_MIME_HEADERS = 128 * 1024;
const MAX_WINDOW_SIZE = 500;
const MAX_PREVIEW_SOURCE_BYTES = 24 * 1024;

const MESSAGE_QUERY: FetchQueryObject = {
  envelope: true,
  flags: true,
  labels: true,
  internalDate: true,
  size: true,
  bodyStructure: true,
  headers: ['references'],
};

function addresses(list: MessageAddressObject[] | undefined): MailAddress[] {
  return (list ?? []).flatMap(({ name, address }) => address ? [{ name: name ?? '', address }] : []);
}

function hasAttachment(part: FetchMessageObject['bodyStructure']): boolean {
  return Boolean(part && (part.disposition?.toLowerCase() === 'attachment'
    || part.dispositionParameters?.filename || part.childNodes?.some(hasAttachment)));
}

function selectedMimeParts(structure: BodyPart | undefined) {
  const display: { part: string; size: number; type: string; alternative?: BodyPart }[] = [];
  const attachments: ImapAttachment[] = [];
  let supported = structure != null;
  function visit(node: BodyPart, depth: number, alternative?: BodyPart) {
    if (depth > 32) { supported = false; return; }
    const disposition = node.disposition?.toLowerCase() ?? null;
    const name = node.dispositionParameters?.filename || node.parameters?.name || null;
    const displayType = node.type === 'text/plain' || node.type === 'text/html';
    const file = disposition === 'attachment' || (!displayType && Boolean(name || node.id));
    if (!file && node.type.startsWith('multipart/')) {
      if (!['multipart/mixed', 'multipart/alternative', 'multipart/related', 'multipart/signed'].includes(node.type)) supported = false;
      node.childNodes?.forEach((child) => visit(child, depth + 1, node.type === 'multipart/alternative' ? node : alternative));
    } else if (!file && (displayType || node.type === 'message/rfc822')) {
      if (displayType && node.part && node.size != null && Number.isSafeInteger(node.size) && node.size >= 0
        && !display.some(({ type }) => type === node.type)) {
        display.push({ part: node.part, size: node.size, type: node.type, alternative });
      } else supported = false;
    } else if (node.part && /^\d+(?:\.\d+)*$/.test(node.part)) {
      attachments.push({ partId: node.part, name, type: node.type, size: node.size ?? null,
        disposition, cid: node.id ?? null, charset: node.parameters?.charset ?? null });
    }
  }
  if (structure) visit(structure.part || structure.childNodes?.length ? structure : { ...structure, part: '1' }, 0);
  if (display.length > 1 && (!display[0].alternative || display[0].alternative !== display[1].alternative)) supported = false;
  return { display, attachments, supported };
}

function mimeSource(headers: Buffer, content: Buffer, additionalHeaders = '') {
  let end = headers.length;
  while (end > 0 && (headers[end - 1] === 10 || headers[end - 1] === 13)) end -= 1;
  return Buffer.concat([
    Buffer.from(additionalHeaders, 'ascii'), headers.subarray(0, end), Buffer.from('\r\n\r\n'), content,
  ]);
}

function fetchPartQueries(part: string, size: number): NonNullable<FetchQueryObject['bodyParts']> {
  const header = part === 'text' ? 'header' : `${part}.mime`;
  return [{ key: header, start: 0, maxLength: MAX_MIME_HEADERS + 1 }, { key: part, start: 0, maxLength: size + 1 }];
}

function messageTagState(message: FetchMessageObject) {
  return {
    keywords: [...(message.flags ?? [])].filter((flag) => !flag.startsWith('\\')),
    labels: [...(message.labels ?? [])].filter((label) => !label.startsWith('\\')),
  };
}

function envelope(message: FetchMessageObject): ImapMessage {
  const fields = message.envelope;
  const receivedAtMs = new Date(message.internalDate || fields?.date || 0).getTime();
  return {
    uid: message.uid,
    messageId: fields?.messageId ?? null,
    references: message.headers?.toString('utf8').match(/<[^\s<>]+>/g) ?? [],
    inReplyTo: fields?.inReplyTo ?? null,
    subject: fields?.subject ?? '',
    from: addresses(fields?.from),
    to: addresses(fields?.to),
    cc: addresses(fields?.cc),
    replyTo: addresses(fields?.replyTo),
    ...messageTagState(message),
    gmailLabels: message.labels != null,
    receivedAt: new Date(Number.isNaN(receivedAtMs) ? 0 : receivedAtMs).toISOString(),
    size: message.size ?? 0,
    seen: message.flags?.has('\\Seen') ?? false,
    flagged: message.flags?.has('\\Flagged') ?? false,
    hasAttachments: hasAttachment(message.bodyStructure),
  };
}

async function fetchSource(client: ImapFlow, uid: number, size: number | undefined, budget?: ImapBatchBudget) {
  if ((size ?? 0) > MAX_MESSAGE_BYTES) throw new MailTransportError('message_too_large');
  const maximum = budget ? Math.min(MAX_MESSAGE_BYTES, budget.bodyBytes) : MAX_MESSAGE_BYTES;
  if (maximum <= 0 || (size ?? 0) > maximum) throw new MailTransportError('batch_body_limit');
  const reserved = budget ? size || maximum : maximum;
  if (budget) budget.bodyBytes -= reserved;
  const raw = await client.fetchOne(uid, { source: { start: 0, maxLength: reserved + 1 } }, { uid: true });
  if (!raw || !raw.source) throw new MailTransportError(client.usable ? 'message_not_found' : 'mail_unavailable');
  if (raw.source.length > reserved) throw new MailTransportError(budget ? 'batch_body_limit' : 'message_too_large');
  if (budget) budget.bodyBytes += reserved - raw.source.length;
  return raw.source;
}

// Quoted terms are matched literally instead of as Gmail search operators.
function gmailSearchQuery(terms: readonly string[]): string {
  return terms.map((term) => term.replaceAll('"', ' ').trim()).filter(Boolean).map((term) => `"${term}"`).join(' ');
}

const SEARCH_ROLE_RANK: Record<string, number> = { '\\Archive': 1, '\\Sent': 2, '\\Drafts': 4, '\\Junk': 5, '\\Trash': 6 };

function searchRank({ path, specialUse }: ImapFolder): number {
  return path === 'INBOX' ? 0 : SEARCH_ROLE_RANK[specialUse ?? ''] ?? 3;
}

function beforeDeadline<T>(operation: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MailTransportError('mail_timeout')), timeout);
  });
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

export function createMailTransport(openSocket: SmtpConnect = connect, {
  operationTimeout = 15_000, folderTimeout = 6_000, syncTimeout = 20_000, searchFolderTimeout = 12_000,
  sessionIdleTimeout = 2_000,
} = {}) {
  const transport = createSocketsTransport((address, options) => openSocket(address, {
    secureTransport: options?.secureTransport ?? 'off',
    allowHalfOpen: options?.allowHalfOpen ?? false,
  }));

  function makeClient(options: ImapConnection) {
    const useStartTls = options.mode === 'starttls';
    const client = new ImapFlow({
      host: options.host,
      port: options.port ?? (useStartTls ? 143 : 993),
      secure: !useStartTls,
      doSTARTTLS: useStartTls,
      auth: 'accessToken' in options
        ? { user: options.user, accessToken: options.accessToken }
        : { user: options.user, pass: options.password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      disableAutoIdle: true,
      logger: false,
      transport,
    });
    // The operation promise reports failures to its caller.
    client.on('error', () => {});
    return client;
  }

  function connectionError(error: unknown) {
    if (error instanceof MailTransportError) return error;
    return new MailTransportError(error instanceof AuthenticationFailure ? 'authentication_failed' : 'mail_unavailable');
  }

  async function withClient<T>(options: ImapConnection, task: (client: ImapFlow) => Promise<T>,
    timeout = operationTimeout, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const client = makeClient(options);
    const abort = () => client.close();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await beforeDeadline(client.connect().then(() => task(client)), timeout);
    } catch (error) {
      throw connectionError(error);
    } finally {
      signal?.removeEventListener('abort', abort);
      client.close();
    }
  }

  function createImapSession(account: MailAccount) {
    let idle: ReturnType<typeof setTimeout> | undefined;
    let client: ImapFlow | undefined;
    let busy = false;
    function close() {
      clearTimeout(idle);
      client?.close();
      client = undefined;
    }
    async function run<T>(task: (client: ImapFlow) => Promise<T>, timeout: number, retryRead = false): Promise<T> {
      if (busy) return withClient(account.imap, task, timeout);
      const deadline = Date.now() + timeout;
      clearTimeout(idle);
      if (client && !client.usable) close();
      const reused = client != null;
      const selected = client ??= makeClient(account.imap);
      busy = true;
      try {
        return await beforeDeadline(reused ? task(selected) : selected.connect().then(() => task(selected)), timeout);
      } catch (error) {
        const failure = connectionError(error);
        const retry = retryRead && reused && client === selected && failure.code === 'mail_unavailable';
        close();
        const remaining = deadline - Date.now();
        if (retry && remaining > 0) return await withClient(account.imap, task, remaining);
        throw failure;
      } finally {
        busy = false;
        if (client) idle = setTimeout(close, sessionIdleTimeout);
      }
    }
    const runRead: UseImapClient = (task, timeout) => run(task, timeout, true);
    return {
      runMessageBatch: runSelectedBatch.bind(undefined, run),
      readMessage: (mailbox: string, uidValidity: string, uid: number) => readMessage(account, mailbox, uidValidity, uid, runRead),
      readMessageAttachment: (mailbox: string, uidValidity: string, uid: number, part: string) =>
        readMessageAttachment(account, mailbox, uidValidity, uid, part, runRead),
      close,
    };
  }

  async function withSelectedMailbox<T>(
    client: ImapFlow,
    mailbox: string,
    options: { readOnly: boolean; uidValidity?: string },
    task: (selected: MailboxObject) => Promise<T>,
  ): Promise<T> {
    const lock = await client.getMailboxLock(mailbox, { readOnly: options.readOnly });
    try {
      const selected = client.mailbox;
      if (!selected) throw new MailTransportError('mail_unavailable');
      if (options.uidValidity != null && selected.uidValidity.toString() !== options.uidValidity) {
        throw new MailTransportError('mailbox_changed');
      }
      return await task(selected);
    } finally {
      lock.release();
    }
  }

  function withMailbox<T>(
    account: MailAccount,
    mailbox: string,
    options: { readOnly: boolean; uidValidity?: string },
    task: (client: ImapFlow, selected: MailboxObject) => Promise<T>,
    timeout = operationTimeout,
    useClient: UseImapClient = (task, time) => withClient(account.imap, task, time),
  ): Promise<T> {
    return useClient((client) => withSelectedMailbox(client, mailbox, options, (selected) => task(client, selected)), timeout);
  }

  async function readFolders(client: ImapFlow, includeServerRoles = false): Promise<ImapFolder[]> {
    return (await client.list())
      .filter(({ flags }) => !flags.has('\\Noselect') && !flags.has('\\NonExistent'))
      .map(({ path, name, specialUse, delimiter, flags }) => ({
        path, name, delimiter: delimiter || null,
        specialUse: specialUse ?? (includeServerRoles
          ? ['\\All', '\\Archive', '\\Drafts', '\\Junk', '\\Sent', '\\Trash'].find((role) => flags.has(role)) ?? null
          : null),
      }));
  }

  function listMailboxes(account: MailAccount, timeout = operationTimeout): Promise<ImapFolder[]> {
    return withClient(account.imap, readFolders, Math.min(timeout, operationTimeout));
  }

  async function verifyImapAccount(account: MailAccount): Promise<void> {
    await withMailbox(account, 'INBOX', { readOnly: true }, async () => {});
  }

  function readWindow(client: ImapFlow, mailbox: string, limit: number): Promise<ImapWindow> {
    const count = Number.isSafeInteger(limit) ? Math.min(MAX_WINDOW_SIZE, Math.max(1, limit)) : 50;
    return withSelectedMailbox(client, mailbox, { readOnly: true }, async (selected) => {
      const total = selected.exists;
      const uidValidity = selected.uidValidity.toString();
      const first = Math.max(1, total - count + 1);
      const records = total === 0 ? [] : await client.fetchAll(`${first}:${total}`, MESSAGE_QUERY);
      const messages = records.map(envelope);
      messages.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.uid - a.uid);
      // Do not reconcile absences off a partial FETCH or a mailbox that changed during FETCH.
      const stable = selected.exists === total && selected.uidValidity.toString() === uidValidity
        && records.length === total - first + 1;
      return {
        mailbox,
        uidValidity,
        messages,
        total,
        complete: stable && first === 1,
        minUid: stable && messages.length ? Math.min(...messages.map(({ uid }) => uid)) : null,
      };
    });
  }

  function listMessages(account: MailAccount, mailbox: string, limit: number): Promise<ImapWindow> {
    return withClient(account.imap, (client) => readWindow(client, mailbox, limit));
  }

  async function searchMailbox(client: ImapFlow, folder: ImapFolder, terms: readonly string[], limit: number, position?: ImapSearchPosition) {
    return withSelectedMailbox(client, folder.path, { readOnly: true, uidValidity: position?.uidValidity }, async (selected) => {
      if (selected.exists === 0) return { hits: [] };
      const uidValidity = selected.uidValidity.toString();
      const uid = position?.beforeUid === undefined ? undefined : `1:${position.beforeUid - 1}`;
      const gmraw = client.capabilities.has('X-GM-EXT-1') ? gmailSearchQuery(terms) : '';
      // SearchObject compiles nested OR and NOT. Apply an AND to the TEXT
      // terms through De Morgan's law so distinct fields can match.
      const match = gmraw ? { gmraw } : terms.length === 1 ? { text: terms[0] }
        : { not: { or: terms.map((text) => ({ not: { text } })) } };
      const matches = await client.search({ ...match, ...(uid ? { uid } : {}) }, { uid: true });
      if (!Array.isArray(matches)) throw new MailTransportError('mail_unavailable');
      if (!matches.length) return { hits: [] };
      const uids = matches.sort((a, b) => b - a).slice(0, limit);
      const records = await client.fetchAll(uids.join(','), MESSAGE_QUERY, { uid: true });
      if (!client.mailbox || client.mailbox.path !== selected.path) throw new MailTransportError('mail_unavailable');
      if (client.mailbox.uidValidity.toString() !== uidValidity) throw new MailTransportError('mailbox_changed');
      const hits = records.map<ImapSearchHit>((record) => ({
        mailbox: folder.path, uidValidity, specialUse: folder.specialUse, message: envelope(record),
      }));
      const next = matches.length > uids.length ? { mailbox: folder.path, uidValidity, beforeUid: uids.at(-1)! } : undefined;
      return { hits, next };
    });
  }

  function searchMessages(account: MailAccount, query: string, limit: number, position?: ImapSearchPosition,
    { onHits, signal }: { onHits?: (hits: ImapSearchHit[]) => void; signal?: AbortSignal } = {}) {
    const terms = mailSearchTerms(query);
    if (!terms.length) return Promise.resolve({ hits: [], next: undefined, incomplete: undefined });
    const deadline = Date.now() + syncTimeout;
    return withClient(account.imap, async (client) => {
      const folders = await readFolders(client, true);
      const allMail = client.capabilities.has('X-GM-EXT-1')
        ? folders.find(({ specialUse }) => specialUse === '\\All') : undefined;
      const ordered = allMail
        ? [...folders.filter(({ path }) => path === 'INBOX'), allMail,
          ...folders.filter(({ specialUse }) => ['\\Junk', '\\Trash', '\\Drafts'].includes(specialUse ?? ''))]
        : folders.sort((a, b) => searchRank(a) - searchRank(b) || a.path.localeCompare(b.path));
      const start = position ? ordered.findIndex(({ path }) => path === position.mailbox) : 0;
      if (start < 0) throw new MailTransportError('mailbox_changed');
      const hits: ImapSearchHit[] = [];
      let incomplete = position?.incomplete === true;
      let next: ImapSearchPosition | undefined;
      for (let i = start; i < ordered.length; i++) {
        const folder = ordered[i];
        const resume = i === start ? position : undefined;
        const remaining = deadline - Date.now() - 250;
        if (remaining <= 0 && i === start) throw new MailTransportError('mail_timeout');
        if (remaining <= 0 || hits.length >= limit) {
          next = resume ?? { mailbox: folder.path };
          break;
        }
        try {
          const page = await beforeDeadline(
            searchMailbox(client, folder, terms, limit - hits.length, resume),
            Math.min(remaining, searchFolderTimeout),
          );
          hits.push(...page.hits);
          if (page.hits.length) onHits?.(page.hits);
          if (page.next) {
            next = page.next;
            break;
          }
        } catch (error) {
          incomplete = true;
          if (!client.usable || (error instanceof MailTransportError && error.code === 'mail_timeout')) {
            if (ordered[i + 1]) next = { mailbox: ordered[i + 1].path };
            break;
          }
        }
      }
      return {
        hits: hits.sort((a, b) => b.message.receivedAt.localeCompare(a.message.receivedAt) || b.message.uid - a.message.uid),
        ...(next ? { next: { ...next, incomplete } } : {}),
        ...(incomplete ? { incomplete: true } : {}),
      };
    }, syncTimeout, signal);
  }

  async function listMailboxWindows(account: MailAccount, limit: number, maxFolders = 8, resumeAt = 0) {
    const count = Number.isSafeInteger(maxFolders) ? Math.min(25, Math.max(1, maxFolders)) : 8;
    let folders: ImapFolder[] = [];
    const windows: ImapWindow[] = [];
    const failedFolders = new Set<string>();
    let selectedCount = 0;
    let attempted = 0;
    let offset = 0;
    try {
      await withClient(account.imap, async (client) => {
        folders = await readFolders(client);
        const inboxFirst = [...folders.filter(({ path }) => path === 'INBOX'), ...folders.filter(({ path }) => path !== 'INBOX')];
        const selected = inboxFirst.slice(0, count);
        selectedCount = selected.length;
        offset = selectedCount ? resumeAt % selectedCount : 0;
        for (const { path } of selected) failedFolders.add(path);
        for (const { path } of [...selected.slice(offset), ...selected.slice(0, offset)]) {
          attempted += 1;
          try {
            windows.push(await beforeDeadline(readWindow(client, path, limit), folderTimeout));
            failedFolders.delete(path);
          } catch (error) {
            if (error instanceof MailTransportError && error.code === 'mail_timeout') {
              client.close();
              break;
            }
            if (!client.usable) break;
          }
        }
      }, syncTimeout);
    } catch (error) {
      if (!(error instanceof MailTransportError && error.code === 'mail_timeout' && attempted > 0)) throw error;
      // Give the unfinished folder a fresh budget when this scan already returned a window.
      if (windows.length > 0) attempted -= 1;
    }
    const nextFolder = attempted < selectedCount ? (offset + attempted) % selectedCount : 0;
    return { folders, windows, failedFolders: [...failedFolders], nextFolder };
  }

  function readMessageSource(account: MailAccount, mailbox: string, uidValidity: string, uid: number): Promise<Uint8Array> {
    return withMailbox(account, mailbox, { readOnly: true, uidValidity }, async (client) => {
      const info = await client.fetchOne(uid, { size: true }, { uid: true });
      if (!info) throw new MailTransportError('message_not_found');
      return fetchSource(client, uid, info.size);
    });
  }

  async function messageBody(client: ImapFlow, mailbox: string, uidValidity: string, message: FetchMessageObject,
    budget?: ImapBatchBudget): Promise<ImapMessageBody> {
    const { attachments, display, supported } = selectedMimeParts(message.bodyStructure);
    const details = { ...envelope(message), mailbox, uidValidity, ...(message.bodyStructure ? { attachments } : {}) };
    if (supported && !display.length && attachments.length) return { ...details, text: '', html: '' };
    if (supported && display.length && attachments.length) {
      const expected = display.reduce((sum, part) => sum + part.size + MAX_MIME_HEADERS, 0);
      if (expected <= MAX_MESSAGE_BYTES && expected <= (budget?.bodyBytes ?? MAX_MESSAGE_BYTES)) {
        if (budget) budget.bodyBytes -= expected;
        const response = await client.fetchOne(message.uid, {
          bodyParts: display.flatMap(({ part, size }) => fetchPartQueries(part, size)),
        }, { uid: true });
        const parts = response && response.bodyParts;
        if (parts) {
          const sources = display.map(({ part, size }) => {
            const headers = parts.get(`${part}.mime`);
            const content = parts.get(part);
            return headers?.length && headers.length <= MAX_MIME_HEADERS && content?.length === size
              ? { source: mimeSource(headers, content), bytes: headers.length + content.length } : null;
          });
          if (sources.every((part) => part !== null)) {
            if (budget) budget.bodyBytes += expected - sources.reduce((sum, { bytes }) => sum + bytes, 0);
            try {
              const bodies = await Promise.all(sources.map(({ source }) => PostalMime.parse(source, { maxHeadersSize: MAX_MIME_HEADERS })));
              if (bodies.every((body, index) => display[index].size === 0
                || typeof (display[index].type === 'text/html' ? body.html : body.text) === 'string')) {
                return { ...details, text: bodies.map(({ text }) => text ?? '').join(''), html: bodies.map(({ html }) => html ?? '').join('') };
              }
            } catch {
              // A summary can disagree with the MIME headers; use the original message.
            }
          }
        }
      }
    }
    const source = await fetchSource(client, message.uid, message.size, budget);
    try {
      const parsed = await PostalMime.parse(source, { maxNestingDepth: 64, maxHeadersSize: MAX_MIME_HEADERS });
      return { ...details, text: parsed.text ?? '', html: parsed.html ?? '' };
    } catch {
      throw new MailTransportError('invalid_message');
    }
  }

  function readMessageAttachment(account: MailAccount, mailbox: string, uidValidity: string, uid: number, part: string, useClient?: UseImapClient) {
    return withMailbox(account, mailbox, { readOnly: true, uidValidity }, async (client) => {
      const message = await client.fetchOne(uid, { bodyStructure: true }, { uid: true });
      const structure = message ? message.bodyStructure : undefined;
      const attachment = selectedMimeParts(structure).attachments.find(({ partId }) => partId === part);
      if (!attachment) throw new MailTransportError(client.usable ? 'message_not_found' : 'mail_unavailable');
      if ((attachment.size ?? 0) > MAX_ATTACHMENT_BYTES) throw new MailTransportError('message_too_large');
      const section = structure?.childNodes ? part : 'text';
      const response = await client.fetchOne(uid, { bodyParts: fetchPartQueries(section, MAX_ATTACHMENT_BYTES) }, { uid: true });
      const headers = response && (section === 'text' ? response.headers : response.bodyParts?.get(`${section}.mime`));
      const content = response && response.bodyParts?.get(section);
      if (!headers || !content) throw new MailTransportError(client.usable ? 'message_not_found' : 'mail_unavailable');
      if (headers.length > MAX_MIME_HEADERS || content.length > MAX_ATTACHMENT_BYTES) throw new MailTransportError('message_too_large');
      if (attachment.size != null && content.length !== attachment.size) throw new MailTransportError('invalid_message');
      // Multipart transfer encodings leave the container's bytes intact.
      if (attachment.type.startsWith('multipart/')) return { content: new Uint8Array(content), attachment };
      try {
        const { attachments: [attachmentBody] } = await PostalMime.parse(mimeSource(headers, content, 'Content-Disposition: attachment\r\n'), {
          maxHeadersSize: MAX_MIME_HEADERS + 128, forceRfc822Attachments: true,
        });
        if (!attachmentBody || typeof attachmentBody.content === 'string') throw new Error('Missing attachment payload');
        return { content: new Uint8Array(attachmentBody.content), attachment };
      } catch {
        throw new MailTransportError('invalid_message');
      }
    }, undefined, useClient);
  }

  function readMessage(account: MailAccount, mailbox: string, uidValidity: string, uid: number, useClient?: UseImapClient): Promise<ImapMessageBody> {
    return withMailbox(account, mailbox, { readOnly: true, uidValidity }, async (client) => {
      const message = await client.fetchOne(uid, MESSAGE_QUERY, { uid: true });
      if (!message) throw new MailTransportError(client.usable ? 'message_not_found' : 'mail_unavailable');
      return messageBody(client, mailbox, uidValidity, message);
    }, undefined, useClient);
  }

  function readMessagePreviews(account: MailAccount, mailbox: string, uidValidity: string, uids: number[]): Promise<Record<number, string>> {
    return withMailbox(account, mailbox, { readOnly: true, uidValidity }, async (client) => {
      const records = await client.fetchAll(uids.join(','), { source: { start: 0, maxLength: MAX_PREVIEW_SOURCE_BYTES } }, { uid: true });
      const previews: Record<number, string> = {};
      for (const { uid, source } of records) {
        if (!source) continue;
        try {
          const parsed = await PostalMime.parse(source.subarray(0, MAX_PREVIEW_SOURCE_BYTES), {
            maxNestingDepth: 24, maxHeadersSize: MAX_PREVIEW_SOURCE_BYTES,
          });
          previews[uid] = parsed.text?.slice(0, 2400) ?? '';
        } catch {
          previews[uid] = '';
        }
      }
      return previews;
    });
  }

  function patchMessage(
    account: MailAccount, mailbox: string, uidValidity: string, uid: number,
    flags: FlagPatch,
  ): Promise<{ uid: number; seen: boolean; flagged: boolean }> {
    return withMailbox(account, mailbox, { readOnly: false, uidValidity }, async (client) => {
      const { add, remove } = flagChanges(flags);
      if ((add.length && !await client.messageFlagsAdd(uid, add, { uid: true }))
          || (remove.length && !await client.messageFlagsRemove(uid, remove, { uid: true }))) {
        throw new MailTransportError('mail_unavailable');
      }
      const updated = await client.fetchOne(uid, { flags: true }, { uid: true });
      if (!updated) throw new MailTransportError('message_not_found');
      return { uid, seen: updated.flags?.has('\\Seen') ?? false, flagged: updated.flags?.has('\\Flagged') ?? false };
    });
  }

  function flagChanges(flags: FlagPatch) {
    const changes = Object.entries({ '\\Seen': flags.seen, '\\Flagged': flags.flagged });
    return {
      add: changes.filter(([, value]) => value === true).map(([flag]) => flag),
      remove: changes.filter(([, value]) => value === false).map(([flag]) => flag),
    };
  }

  function patchMessageTags(account: MailAccount, mailbox: string, uidValidity: string, uid: number, patch: ImapTagPatch) {
    return withMailbox(account, mailbox, { readOnly: false, uidValidity }, (client) => patchSelectedTags(client, uid, patch));
  }

  async function patchSelectedTags(client: ImapFlow, uid: number, patch: ImapTagPatch) {
    const updateLabels = patch.addLabels.length > 0 || patch.removeLabels.length > 0;
    if (updateLabels && !client.capabilities.has('X-GM-EXT-1')) {
      throw new MailTransportError('labels_not_supported');
    }
    const query = { flags: true, labels: true };
    const byUid = { uid: true };
    const before = await client.fetchOne(uid, query, byUid);
    if (!before) throw new MailTransportError('message_not_found');
    const current = messageTagState(before);
    const keywords = new Set(current.keywords.map((keyword) => keyword.toLowerCase()));
    const labels = new Set(current.labels);
    const add = patch.add.filter((keyword) => !keywords.has(keyword.toLowerCase()));
    const remove = patch.remove.filter((keyword) => keywords.has(keyword.toLowerCase()));
    const addLabels = patch.addLabels.filter((label) => !labels.has(label));
    const removeLabels = patch.removeLabels.filter((label) => labels.has(label));
    if (addLabels.length) {
      const existing = new Set((await client.list()).map(({ path }) => path));
      for (const label of addLabels) {
        // The final FETCH confirms the outcome even if another client created the label first.
        if (!existing.has(label)) await client.mailboxCreate(label).catch(() => {});
      }
    }
    if (add.length) await client.messageFlagsAdd(uid, add, byUid);
    if (remove.length) await client.messageFlagsRemove(uid, remove, byUid);
    const gmailLabels = { ...byUid, useLabels: true };
    if (addLabels.length) await client.messageFlagsAdd(uid, addLabels, gmailLabels);
    if (removeLabels.length) await client.messageFlagsRemove(uid, removeLabels, gmailLabels);
    const updated = await client.fetchOne(uid, query, byUid);
    if (!updated) throw new MailTransportError('message_not_found');
    const state = messageTagState(updated);
    const newKeywords = new Set(state.keywords.map((keyword) => keyword.toLowerCase()));
    const newLabels = new Set(state.labels);
    const tagsApplied = patch.add.every((keyword) => newKeywords.has(keyword.toLowerCase()))
      && patch.remove.every((keyword) => !newKeywords.has(keyword.toLowerCase()))
      && patch.addLabels.every((label) => newLabels.has(label))
      && patch.removeLabels.every((label) => !newLabels.has(label));
    return {
      uid, ...state, tagsApplied,
      seen: updated.flags?.has('\\Seen') ?? false, flagged: updated.flags?.has('\\Flagged') ?? false,
    };
  }

  function patchMailboxKeywords(account: MailAccount, mailbox: string, uidValidity: string, updates: ImapKeywordUpdate[],
    timeout = operationTimeout): Promise<ImapKeywordResult[]> {
    let storeAttempted = false;
    return withMailbox(account, mailbox, { readOnly: false, uidValidity }, async (client) => {
      const groups = new Map<string, { flag: string; add: boolean; uids: number[] }>();
      for (const { uid, keyword, add } of updates) {
        const flag = imapFlag(keyword);
        if (!flag) continue;
        const key = `${add}/${flag}`;
        const group = groups.get(key) ?? { flag, add, uids: [] };
        group.uids.push(uid);
        groups.set(key, group);
      }
      for (const { flag, add, uids } of groups.values()) {
        const sequence = uids.join(',');
        storeAttempted = true;
        if (add) await client.messageFlagsAdd(sequence, [flag], { uid: true });
        else await client.messageFlagsRemove(sequence, [flag], { uid: true });
      }
      const confirmed = await client.fetchAll(updates.map(({ uid }) => uid).join(','), { flags: true }, { uid: true });
      const byUid = new Map(confirmed.map((record) => [record.uid, jmapKeywords({
        seen: record.flags?.has('\\Seen') ?? false,
        flagged: record.flags?.has('\\Flagged') ?? false,
        keywords: messageTagState(record).keywords,
      })]));
      const missing = updates.filter(({ uid }) => !byUid.has(uid));
      if (missing.length) {
        const present = await client.search({ uid: missing.map(({ uid }) => uid).join(',') }, { uid: true });
        if (!present || present.length) throw new MailTransportError('mail_unavailable');
      }
      return updates.map<ImapKeywordResult>(({ uid, keyword, add }) => {
        const keywords = byUid.get(uid);
        if (!keywords) return { uid, error: 'notFound' };
        return { uid, keywords, ...(imapFlag(keyword) && Object.hasOwn(keywords, keyword) === add ? {} : { error: 'forbidden' }) };
      });
    }, Math.min(timeout, operationTimeout)).catch((error) => {
      if (storeAttempted) throw new MailTransportError('keyword_write_unknown');
      throw error;
    });
  }

  async function sourceUidPresent(client: ImapFlow, uid: number) {
    const source = client.mailbox;
    if (!source) throw new MailTransportError('mail_unavailable');
    const { path, uidValidity } = source;
    const remaining = await client.search({ uid: String(uid) }, { uid: true });
    if (!client.mailbox || client.mailbox.path !== path) throw new MailTransportError('mail_unavailable');
    if (client.mailbox.uidValidity !== uidValidity) throw new MailTransportError('mailbox_changed');
    if (!Array.isArray(remaining)) throw new MailTransportError('mail_unavailable');
    return remaining.length > 0;
  }

  async function moveSelectedMessage(client: ImapFlow, mailbox: string, uid: number, destination: string) {
    if (mailbox === destination) throw new MailTransportError('same_mailbox');
    if (!client.capabilities.has('MOVE')) throw new MailTransportError('move_not_supported');
    if (!await sourceUidPresent(client, uid)) return { status: 'absent' as const };
    const moved = await client.messageMove(uid, destination, { uid: true });
    if (!moved || await sourceUidPresent(client, uid)) throw new MailTransportError('mail_unavailable');
    return {
      status: 'moved' as const,
      destination,
      uid: moved.uidMap?.get(uid) ?? null,
      uidValidity: moved.uidValidity?.toString() ?? null,
    };
  }

  function moveMessage(account: MailAccount, mailbox: string, uidValidity: string, uid: number, destination: string) {
    if (mailbox === destination) throw new MailTransportError('same_mailbox');
    return withMailbox(account, mailbox, { readOnly: false, uidValidity }, (client) =>
      moveSelectedMessage(client, mailbox, uid, destination));
  }

  function trashMessage(account: MailAccount, mailbox: string, uidValidity: string, uid: number) {
    return moveToRole(account, mailbox, uidValidity, uid, 'trash');
  }

  async function archiveGmailFromSelected(client: ImapFlow, mailbox: string, uid: number, list: () => Promise<FolderList>) {
    if (!await sourceUidPresent(client, uid)) return { status: 'absent' as const };
    // Gmail archive removes Inbox membership while retaining All Mail and every other label.
    const accepted = await client.messageFlagsRemove(uid, ['\\Inbox'], { uid: true, useLabels: true });
    if (!await sourceUidPresent(client, uid)) return { status: 'moved' as const };
    if (client.capabilities.has('MOVE')) {
      const allMail = folderWithRole(await list(), '\\All');
      if (allMail) {
        try {
          return await moveSelectedMessage(client, mailbox, uid, allMail.path);
        } catch (error) {
          if (!(error instanceof MailTransportError) || error.code !== 'mail_unavailable') throw error;
          if (!await sourceUidPresent(client, uid)) return { status: 'moved' as const };
          if (accepted) throw error;
        }
      }
    }
    throw new MailTransportError(accepted ? 'mail_unavailable' : 'archive_rejected');
  }

  type FolderList = Awaited<ReturnType<ImapFlow['list']>>;

  function folderWithRole(folders: FolderList, role: string) {
    return folders.find(({ flags }) =>
      flags.has(role) && !flags.has('\\Noselect') && !flags.has('\\NonExistent'));
  }

  function moveDestination(folders: FolderList, action: MoveAction): string {
    const destination = folderWithRole(folders, MOVE_ROLES[action]);
    if (!destination) throw new MailTransportError(`${action}_not_configured`);
    return destination.path;
  }

  function moveToRole(account: MailAccount, mailbox: string, uidValidity: string, uid: number, action: MoveAction) {
    return withClient(account.imap, async (client) => {
      if (action === 'archive' && client.capabilities.has('X-GM-EXT-1')) {
        if (mailbox.toUpperCase() !== 'INBOX') throw new MailTransportError('archive_requires_inbox');
        return withSelectedMailbox(client, mailbox, { readOnly: false, uidValidity }, () =>
          archiveGmailFromSelected(client, mailbox, uid, () => client.list()));
      }
      const destination = moveDestination(await client.list(), action);
      return withSelectedMailbox(client, mailbox, { readOnly: false, uidValidity }, () =>
        moveSelectedMessage(client, mailbox, uid, destination));
    });
  }

  function batchError(error: unknown): ImapBatchResult {
    return { error: error instanceof MailTransportError ? error.code : 'mail_unavailable' };
  }

  async function patchFlagGroup(client: ImapFlow, uids: number[], flags: FlagPatch): Promise<ImapBatchResult[]> {
    const byUid = { uid: true };
    const query = { flags: true };
    const { add, remove } = flagChanges(flags);
    // UID STORE skips missing UIDs. Confirm both existence and flag state with one FETCH.
    const sequence = uids.join(',');
    const added = !add.length || await client.messageFlagsAdd(sequence, add, byUid);
    const removed = !remove.length || await client.messageFlagsRemove(sequence, remove, byUid);
    const confirmed = await client.fetchAll(sequence, query, byUid);
    const byMessage = new Map(confirmed.flatMap(({ uid, flags }) => flags ? [[uid, flags] as const] : []));
    const missing = uids.filter((uid) => !byMessage.has(uid));
    const unresolved = missing.length ? await client.search({ uid: missing.join(',') }, byUid).catch(() => false as const) : [];
    return uids.map((uid) => {
      const actual = byMessage.get(uid);
      if (!actual) return { error: !unresolved || unresolved.includes(uid) ? 'mail_unavailable' : 'message_not_found' };
      if ((!added && add.some((flag) => !actual.has(flag))) || (!removed && remove.some((flag) => actual.has(flag)))) {
        return { error: 'mail_unavailable' };
      }
      return { value: { uid, seen: actual.has('\\Seen'), flagged: actual.has('\\Flagged') } };
    });
  }

  function runMessageBatch(account: MailAccount, mailbox: string, uidValidity: string, operations: ImapBatchOperation[],
    budget: ImapBatchBudget, timeout = operationTimeout, deferredWrites = new Set<number>(),
    onRead?: (position: number, result: ImapBatchResult) => void): Promise<ImapBatchResult[]> {
    return runSelectedBatch((task, time) => withClient(account.imap, task, time), mailbox, uidValidity, operations,
      budget, timeout, deferredWrites, onRead);
  }

  async function runSelectedBatch(useClient: UseImapClient, mailbox: string, uidValidity: string, operations: ImapBatchOperation[],
    budget: ImapBatchBudget, timeout = operationTimeout, deferredWrites = new Set<number>(),
    onRead?: (position: number, result: ImapBatchResult) => void): Promise<ImapBatchResult[]> {
    const outcomes: (ImapBatchResult | undefined)[] = Array.from({ length: operations.length });
    const readOnly = operations.every(({ type }) => type === 'read');
    function record(position: number, result: ImapBatchResult) {
      const completed = outcomes[position];
      if (completed) return completed;
      outcomes[position] = result;
      if (operations[position].type === 'read') onRead?.(position, result);
      else if ('error' in result
        && (result.error === 'mail_timeout' || result.error === 'mail_unavailable')) deferredWrites.add(operations[position].uid);
      return result;
    }
    try {
      await useClient((client) => withSelectedMailbox(client, mailbox, { readOnly, uidValidity }, async () => {
        let folders: FolderList | undefined;
        for (let index = 0; index < operations.length && client.usable;) {
          const operation = operations[index];
          const { uid } = operation;
          let end = index + 1;
          try {
            if (operation.type === 'read') {
              while (operations[end]?.type === 'read') end += 1;
              const uids = new Set(operations.slice(index, end).map((entry) => entry.uid));
              const messages = await client.fetchAll([...uids].join(','), MESSAGE_QUERY, { uid: true });
              const byUid = new Map(messages.map((message) => [message.uid, message]));
              for (let item = index; item < end; item += 1) {
                const message = byUid.get(operations[item].uid);
                record(item, message ? await messageBody(client, mailbox, uidValidity, message, budget)
                  .then((value): ImapBatchResult => ({ value }), batchError) : { error: 'message_not_found' });
              }
            } else if (deferredWrites.has(uid)) {
              record(index, { error: 'mail_unavailable' });
            } else if (operation.type === 'flags') {
              const uids = new Set([uid]);
              let next = operations[end];
              while (next?.type === 'flags' && !uids.has(next.uid) && !deferredWrites.has(next.uid)
                && next.flags.seen === operation.flags.seen && next.flags.flagged === operation.flags.flagged) {
                uids.add(next.uid);
                next = operations[++end];
              }
              const results = await patchFlagGroup(client, [...uids], operation.flags);
              for (const [position, result] of results.entries()) record(index + position, result);
            } else if (operation.type === 'tags') {
              record(index, { value: await patchSelectedTags(client, uid, operation.tags) });
            } else if (operation.role === 'archive' && client.capabilities.has('X-GM-EXT-1')) {
              if (mailbox.toUpperCase() !== 'INBOX') throw new MailTransportError('archive_requires_inbox');
              record(index, { value: await archiveGmailFromSelected(client, mailbox, uid, async () => folders ??= await client.list()) });
            } else {
              folders ??= await client.list();
              const destination = moveDestination(folders, operation.role);
              record(index, { value: await moveSelectedMessage(client, mailbox, uid, destination) });
            }
          } catch (error) {
            for (let item = index; item < end; item += 1) if (!outcomes[item]) record(item, batchError(error));
          }
          index = end;
        }
      }), Math.min(timeout, operationTimeout));
    } catch (error) {
      return outcomes.map((result, index) => result ?? record(index, batchError(error)));
    }
    return outcomes.map((result, index) => result ?? record(index, { error: 'mail_unavailable' }));
  }

  async function submitMessage(account: MailAccount, { to, message }: { to: string[]; message: string | Uint8Array }) {
    if (!account.smtp) throw new MailTransportError('smtp_not_configured');
    const smtp = account.smtp;
    const useStartTls = smtp.mode === 'starttls';
    const size = typeof message === 'string' ? new TextEncoder().encode(message).byteLength : message.byteLength;
    if (size > MAX_MESSAGE_BYTES) throw new MailTransportError('message_too_large');
    const signal = AbortSignal.timeout(30_000);
    let client: Awaited<ReturnType<typeof connectSmtp>>;
    try {
      client = await connectSmtp({
        connect: openSocket,
        host: smtp.host,
        port: smtp.port ?? (useStartTls ? 587 : 465),
        secure: useStartTls ? 'starttls' : 'on',
        auth: 'accessToken' in smtp ? { user: smtp.user, accessToken: smtp.accessToken } : { user: smtp.user, pass: smtp.password },
        signal,
      });
    } catch (error) {
      if (error instanceof CommandError && error.code === 'EAUTH') throw new MailTransportError('authentication_failed');
      // The server has received no message data at this stage.
      throw new MailTransportError('mail_unavailable');
    }
    try {
      const result = await client.send({ from: account.email, to, message }, { signal });
      return { accepted: [...result.accepted], rejected: result.rejected.map(({ recipient }) => recipient) };
    } catch (error) {
      if (error instanceof CommandError && error.responseCode && error.responseCode >= 400
          && error.code !== 'ECONNECTION') {
        throw new MailTransportError('submission_rejected');
      }
      // A connection loss after DATA can hide a successful server acknowledgement.
      throw new MailTransportError('submission_unknown');
    } finally {
      await client.close({ signal }).catch(() => {});
    }
  }

  return { listMailboxes, verifyImapAccount, listMessages, searchMessages, listMailboxWindows, readMessage, readMessageAttachment, readMessagePreviews, readMessageSource, patchMessage, patchMessageTags, patchMailboxKeywords, moveMessage, moveToRole, trashMessage, submitMessage, runMessageBatch, createImapSession };
}

export const {
  listMailboxes, verifyImapAccount, listMessages, searchMessages, listMailboxWindows, readMessage, readMessageAttachment, readMessagePreviews, readMessageSource, patchMessage, patchMessageTags, patchMailboxKeywords, moveMessage, moveToRole, trashMessage, submitMessage, runMessageBatch, createImapSession,
} = createMailTransport();
