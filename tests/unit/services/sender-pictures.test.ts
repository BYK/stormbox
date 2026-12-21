// @vitest-environment happy-dom

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const relay = vi.hoisted(() => ({ senderPicture: vi.fn(), pair: vi.fn(), enabled: true }));
vi.mock('../../../src/sync/backends/imap/attention-relay', () => ({
  AttentionRelay: class { senderPicture = relay.senderPicture; pair = relay.pair; },
}));
vi.mock('../../../src/services/browser-session', () => ({ browserSessionEnabled: () => relay.enabled }));

import {
  clearSenderPictures, requestSenderPicture, senderPictureUrl,
} from '../../../src/services/sender-pictures';

const ANN = 'ann@corp.example';
const DAY = 24 * 60 * 60 * 1000;
const picture = () => new Blob(['png'], { type: 'image/png' });
const failure = (status: number) => Object.assign(new Error('failed'), { status });
let entries: Map<string, Response>;
let time: number;

async function resolved(email: string) {
  requestSenderPicture(email);
  await vi.waitFor(() => expect(senderPictureUrl(email)).toBeDefined());
  return senderPictureUrl(email);
}

/** Drop the in-memory answers as a page reload would. */
async function reload() {
  const kept = new Map(entries);
  await clearSenderPictures();
  entries = kept;
}

beforeEach(() => {
  entries = new Map();
  time = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => time);
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (key: string) => entries.get(key)?.clone(),
      put: async (key: string, response: Response) => { entries.set(key, response); },
    }),
    delete: async () => { entries = new Map(); return true; },
  });
  relay.enabled = true;
  relay.pair.mockReset().mockResolvedValue(undefined);
  relay.senderPicture.mockReset().mockResolvedValue(picture());
});

afterEach(async () => {
  await clearSenderPictures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sender pictures', () => {
  it('sends the hashed address and its domain, once per sender', async () => {
    requestSenderPicture(ANN);
    expect(await resolved(ANN)).toMatch(/^blob:/);
    requestSenderPicture(ANN);
    expect(relay.senderPicture.mock.calls).toEqual([
      [createHash('sha256').update(ANN).digest('hex'), 'corp.example'],
    ]);
    expect(JSON.stringify([...entries.keys()])).not.toContain('ann');
  });

  it('makes no request without a paired relay or a usable domain', async () => {
    expect(await resolved('ann@localhost')).toBe('');
    relay.enabled = false;
    requestSenderPicture(ANN);
    await Promise.resolve();
    expect(relay.senderPicture).not.toHaveBeenCalled();
  });

  it('remembers pictures and misses across reloads until they expire', async () => {
    relay.senderPicture.mockResolvedValueOnce(null);
    expect(await resolved(ANN)).toBe('');
    await reload();
    expect(await resolved(ANN)).toBe('');
    expect(relay.senderPicture).toHaveBeenCalledTimes(1);

    await reload();
    time += 4 * DAY;
    expect(await resolved(ANN)).toMatch(/^blob:/);
    await reload();
    time += 13 * DAY;
    expect(await resolved(ANN)).toMatch(/^blob:/);
    expect(relay.senderPicture).toHaveBeenCalledTimes(2);
  });

  it('keeps showing an expired picture when it cannot be refreshed', async () => {
    await resolved(ANN);
    await reload();
    time += 15 * DAY;
    relay.senderPicture.mockRejectedValue(failure(503));
    expect(await resolved(ANN)).toMatch(/^blob:/);
  });

  it('pairs an expired relay session and repeats the lookup', async () => {
    relay.senderPicture.mockRejectedValueOnce(failure(401));
    expect(await resolved(ANN)).toMatch(/^blob:/);
    expect(relay.pair).toHaveBeenCalledTimes(1);
  });

  it('pauses every lookup after a relay failure and stores no miss', async () => {
    relay.senderPicture.mockRejectedValueOnce(failure(404));
    expect(await resolved(ANN)).toBe('');
    expect(await resolved('bob@corp.example')).toBe('');
    expect(relay.senderPicture).toHaveBeenCalledTimes(1);
    expect(entries.size).toBe(0);

    time += 6 * 60 * 1000;
    requestSenderPicture(ANN);
    await vi.waitFor(() => expect(senderPictureUrl(ANN)).toMatch(/^blob:/));
  });

  it('runs at most four lookups at once', async () => {
    const release: (() => void)[] = [];
    relay.senderPicture.mockImplementation(() => new Promise((resolve) => { release.push(() => resolve(null)); }));
    const senders = Array.from({ length: 6 }, (_, index) => `sender${index}@corp.example`);
    senders.forEach(requestSenderPicture);
    await vi.waitFor(() => expect(release).toHaveLength(4));
    release.splice(0).forEach((finish) => finish());
    await vi.waitFor(() => expect(release).toHaveLength(2));
    release.forEach((finish) => finish());
    await vi.waitFor(() => expect(senders.map(senderPictureUrl)).toEqual(Array(6).fill('')));
  });

  it('forgets every sender on sign-out, including a lookup in flight', async () => {
    let finish!: (value: Blob) => void;
    relay.senderPicture.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    requestSenderPicture(ANN);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await clearSenderPictures();
    finish(picture());
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(senderPictureUrl(ANN)).toBeUndefined();
    expect(entries.size).toBe(0);
  });
});
