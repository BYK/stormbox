import { shallowReactive } from 'vue';

import { JMAP_SERVER_URL } from '../defines';
import { AttentionRelay } from '../sync/backends/imap/attention-relay';
import { normalizeDomain } from '../utils/sender-avatar';
import { browserSessionEnabled } from './browser-session';

const CACHE_NAME = 'stormbox-sender-pictures';
const STORED_AT = 'X-Stored-At';
const DAY = 24 * 60 * 60 * 1000;
const PICTURE_TTL = 14 * DAY;
const MISS_TTL = 3 * DAY;
const RETRY_DELAY = 5 * 60 * 1000;
const MAX_CONCURRENT_LOOKUPS = 4;

const relay = new AttentionRelay((input, init) => fetch(input, init));
/** Object URL per lower-cased address. An empty string means no picture. */
const pictures = shallowReactive(new Map<string, string>());
const pending = new Set<string>();
const retryAt = new Map<string, number>();
const waiting: (() => void)[] = [];
let running = 0;
let pausedUntil = 0;
let session = 0;

/** Lookups go through the paired relay, so other deployments make none. */
export function senderPicturesEnabled(): boolean {
  return browserSessionEnabled(JMAP_SERVER_URL);
}

/** Undefined until `requestSenderPicture` has an answer for the address. */
export function senderPictureUrl(email: string): string | undefined {
  return pictures.get(email);
}

export function requestSenderPicture(email: string): void {
  const domain = normalizeDomain(email.slice(email.lastIndexOf('@') + 1));
  if (!senderPicturesEnabled() || pending.has(email)) return;
  if (!domain) {
    pictures.set(email, '');
    return;
  }
  if (pictures.has(email) && Date.now() < (retryAt.get(email) ?? Infinity)) return;
  void resolvePicture(email, domain);
}

async function resolvePicture(email: string, domain: string): Promise<void> {
  const started = session;
  pending.add(email);
  let picture: Blob | null = null;
  let failed = false;
  try {
    const hash = await sha256(email);
    const cache = await globalThis.caches?.open(CACHE_NAME).catch(() => undefined);
    const key = new URL(`/sender-pictures/${hash}`, globalThis.location.origin).href;
    const stored = await cache?.match(key);
    if (stored) picture = await readStored(stored);
    if (!stored || isExpired(stored, picture)) {
      try {
        picture = await withSlot(() => fetchPicture(hash, domain, started));
        if (started === session) await cache?.put(key, storedResponse(picture)).catch(() => {});
      } catch {
        failed = true;
      }
    }
  } catch {
    failed = true;
  }
  if (started !== session) return;
  pending.delete(email);
  if (failed) retryAt.set(email, Date.now() + RETRY_DELAY);
  else retryAt.delete(email);
  const previous = pictures.get(email);
  pictures.set(email, picture ? URL.createObjectURL(picture) : '');
  if (previous) URL.revokeObjectURL(previous);
}

async function fetchPicture(hash: string, domain: string, started: number): Promise<Blob | null> {
  if (started !== session || Date.now() < pausedUntil) throw new Error('Sender picture lookups are paused.');
  try {
    return await relay.senderPicture(hash, domain).catch(async (error) => {
      if (error?.status !== 401) throw error;
      await relay.pair();
      return relay.senderPicture(hash, domain);
    });
  } catch (error) {
    // A 503 concerns one sender's providers. Anything else affects every lookup.
    if ((error as { status?: number })?.status !== 503) pausedUntil = Date.now() + RETRY_DELAY;
    throw error;
  }
}

async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_LOOKUPS) await new Promise<void>((resolve) => { waiting.push(resolve); });
  else running += 1;
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

function storedResponse(picture: Blob | null): Response {
  return new Response(picture, { headers: {
    [STORED_AT]: String(Date.now()), ...(picture ? { 'Content-Type': picture.type } : {}),
  } });
}

async function readStored(stored: Response): Promise<Blob | null> {
  const type = stored.headers.get('Content-Type');
  return type ? new Blob([await stored.arrayBuffer()], { type }) : null;
}

function isExpired(stored: Response, picture: Blob | null): boolean {
  return Date.now() - Number(stored.headers.get(STORED_AT)) > (picture ? PICTURE_TTL : MISS_TTL);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Forget every looked-up sender, in memory and on disk. */
export async function clearSenderPictures(): Promise<void> {
  session += 1;
  for (const url of pictures.values()) if (url) URL.revokeObjectURL(url);
  pictures.clear();
  pending.clear();
  retryAt.clear();
  pausedUntil = 0;
  await globalThis.caches?.delete(CACHE_NAME);
}
