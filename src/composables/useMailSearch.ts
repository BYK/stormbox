import { computed, onScopeDispose, shallowReactive, shallowRef, watch, type Ref } from 'vue';

import type { DownloadedImapSearchHit } from '../db/imap-search-cache';
import type { Repository } from '../db/repository';
import type { ImapMessageLocation } from '../sync/backends/imap/attention-relay';
import type { JmapMailSearchHit } from '../types/db';
import { MAIL_SEARCH_PAGE_SIZE } from '../utils/mail-search-query';

type Source = { kind: 'jmap'; id: number; label: string } | { kind: 'imap'; id: string; label: string };
type SearchPage = {
  pending?: boolean;
  next?: number | string;
  searched?: boolean;
  incomplete?: boolean;
  failed?: boolean;
  jmap?: JmapMailSearchHit[];
  imap?: ImapMessageLocation[];
};
const sourceKey = (source: Source) => `${source.kind}:${source.id}`;

/** Returns `previous` when a cache read found nothing new, so rows are not rendered again. */
function unlessChanged<T>(previous: T[], next: T[], shown: (hit: T) => unknown = (hit) => hit): T[] {
  return previous.length === next.length
    && next.every((hit, index) => JSON.stringify(shown(hit)) === JSON.stringify(shown(previous[index]))) ? previous : next;
}

// Folder counts and index progress change throughout a sync and are not part of a result row.
const shownJmapHit = ({ folder, row }: JmapMailSearchHit) => [folder.id, folder.name, folder.role, row];

export function useMailSearch(
  ownerId: number,
  query: Readonly<Ref<string>>,
  repo: Readonly<Ref<Repository | undefined>>,
  sources: Readonly<Ref<Source[]>>,
  online: Readonly<Ref<boolean>>,
  startImapRead: () => (locations: ReadonlyArray<{ accountId: string; mailbox: string }>) => void,
) {
  const scheduled = shallowRef(false);
  const pinnedJmap = shallowRef<JmapMailSearchHit>();
  const pinnedImap = shallowRef<ImapMessageLocation>();
  const pages = shallowReactive(new Map<string, SearchPage>());
  const localJmap = shallowReactive(new Map<number, JmapMailSearchHit[]>());
  const imap = shallowRef<DownloadedImapSearchHit[]>([]);
  const localMore = shallowReactive(new Set<number>());
  let current: AbortController | undefined;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let cacheTimer: ReturnType<typeof setTimeout> | undefined;
  let cacheSequence = 0;
  let activeQuery = '';
  let activeRepo: Repository | undefined;
  let cachedLoading = false;

  const jmap = computed(() => sources.value.flatMap((source) => {
    if (source.kind !== 'jmap') return [];
    const page = pages.get(sourceKey(source));
    const rows = online.value && page?.searched ? [] : localJmap.get(source.id) ?? [];
    const combined = new Map(rows.map((hit) => [hit.row.id, hit]));
    const pinned = pinnedJmap.value;
    if (pinned?.row.account_id === source.id) combined.set(pinned.row.id, pinned);
    for (const hit of page?.jmap ?? []) combined.set(hit.row.id, hit);
    return [...combined.values()];
  }));
  const matchingImap = computed(() => {
    if (!online.value) return imap.value;
    const allowed = new Set([...pages.values()].flatMap((page) =>
      page.imap?.map(({ accountId, mailbox, uidValidity, uid }) => JSON.stringify([accountId, mailbox, uidValidity, uid])) ?? []));
    const pinned = pinnedImap.value;
    if (pinned) allowed.add(JSON.stringify([pinned.accountId, pinned.mailbox, pinned.uidValidity, pinned.uid]));
    return imap.value.filter(({ accountId, mailbox, uidValidity, message }) => {
      const page = pages.get(`imap:${accountId}`);
      return !page?.searched || page.failed || page.incomplete || allowed.has(JSON.stringify([accountId, mailbox, uidValidity, message.uid]));
    });
  });
  const loading = computed(() => scheduled.value || [...pages.values()].some(({ pending }) => pending));
  const problems = computed(() => sources.value.flatMap((source) => {
    const page = pages.get(sourceKey(source));
    return page?.failed || page?.incomplete ? [source.label] : [];
  }));
  const canLoadMore = computed(() => online.value ? [...pages.values()].some(({ next }) => next != null) : localMore.size > 0);

  async function loadLocalJmap(source: Extract<Source, { kind: 'jmap' }>, session: AbortController, next = false) {
    const repository = activeRepo;
    if (!repository) return;
    const previous = localJmap.get(source.id) ?? [];
    const offset = next ? previous.length : 0;
    const hits = await repository.searchDownloadedJmapMail(source.id, activeQuery, offset, session.signal);
    if (session !== current || session.signal.aborted) return;
    localJmap.set(source.id, next ? [...previous, ...hits] : hits);
    if (hits.length === MAIL_SEARCH_PAGE_SIZE) localMore.add(source.id);
    else localMore.delete(source.id);
  }

  async function readImapCache(session: AbortController) {
    const repository = activeRepo;
    if (!repository) return;
    const sequence = ++cacheSequence;
    const include = [...pages.values()].flatMap((page) => page.imap ?? []);
    if (pinnedImap.value) include.push(pinnedImap.value);
    const reconcile = startImapRead();
    const hits = await repository.searchDownloadedImapMail(ownerId, activeQuery, include, session.signal);
    if (session === current && !session.signal.aborted && sequence === cacheSequence) {
      const previous = imap.value;
      imap.value = unlessChanged(previous, hits);
      reconcile([...previous, ...include, ...hits]);
    }
  }

  function refreshCache() {
    if (!current || !activeRepo) return;
    const session = current;
    clearTimeout(cacheTimer);
    cacheTimer = setTimeout(() => {
      if (session !== current || session.signal.aborted || !activeRepo) return;
      const repository = activeRepo;
      void readImapCache(session).catch(() => {});
      if (cachedLoading) return;
      cachedLoading = true;
      void Promise.allSettled(sources.value.filter((source) => source.kind === 'jmap').map(async (source) => {
        const key = sourceKey(source);
        const page = pages.get(key);
        if ((!online.value || !page?.searched) && !localJmap.get(source.id)?.length) await loadLocalJmap(source, session);
        const ids = page?.jmap?.map(({ row }) => row.id) ?? [];
        const pin = pinnedJmap.value?.row.account_id === source.id ? pinnedJmap.value : undefined;
        if (!ids.length && !pin) return;
        const currentIds = new Set(ids);
        const hits = await repository.readJmapSearchHits(source.id, pin ? [...new Set([...ids, pin.row.id])] : ids);
        if (session !== current || session.signal.aborted || pages.get(key) !== page) return;
        if (pin && pinnedJmap.value === pin) pinnedJmap.value = hits.find(({ row }) => row.id === pin.row.id);
        const jmap = hits.filter(({ row }) => currentIds.has(row.id));
        if (page?.jmap && unlessChanged(page.jmap, jmap, shownJmapHit) !== page.jmap) pages.set(key, { ...page, jmap });
      })).finally(() => { cachedLoading = false; });
    }, 50);
  }

  async function searchSource(source: Source, session: AbortController, more = false) {
    const repository = activeRepo;
    const key = sourceKey(source);
    const previous = pages.get(key) ?? {};
    if (session !== current || session.signal.aborted || !repository || !online.value) return;
    if (more && (previous.pending || previous.next == null)) return;
    const searchText = activeQuery;
    pages.set(key, { ...previous, pending: true, failed: false });
    try {
      if (source.kind === 'jmap') {
        const page = await repository.searchJmapMail(source.id, searchText, more ? Number(previous.next) : 0, { signal: session.signal });
        if (session !== current || session.signal.aborted) return;
        const hits = new Map((more ? previous.jmap ?? [] : []).map((hit) => [hit.row.id, hit]));
        for (const hit of page.hits) hits.set(hit.row.id, hit);
        pages.set(key, { searched: true, jmap: [...hits.values()], next: page.nextPosition });
      } else {
        let cursor = more ? String(previous.next) : undefined;
        let incomplete = more && previous.incomplete;
        let page;
        do {
          const next = await repository.searchImapMail(ownerId, source.id, searchText, cursor, session.signal, (locations) => {
            const page = pages.get(key);
            if (session !== current || session.signal.aborted || !page?.pending) return;
            pages.set(key, { ...page, imap: [...page.imap ?? [], ...locations] });
            void readImapCache(session).catch(() => {});
          });
          if (session !== current || session.signal.aborted) return;
          if (next.nextCursor != null && next.nextCursor === cursor) throw new Error('IMAP search did not advance.');
          page = next;
          cursor = next.nextCursor;
          incomplete ||= next.incomplete;
        } while (page.hits.length === 0 && cursor);
        const locations = page.hits.map(({ mailbox, uidValidity, message }) => ({ accountId: source.id, mailbox, uidValidity, uid: message.uid }));
        pages.set(key, { searched: true, incomplete, imap: more ? [...previous.imap ?? [], ...locations] : locations, next: cursor });
        await readImapCache(session);
      }
    } catch {
      if (session === current && !session.signal.aborted) pages.set(key, { ...pages.get(key), pending: false, failed: true });
    }
  }

  function stop() {
    clearTimeout(startTimer);
    clearTimeout(cacheTimer);
    scheduled.value = false;
    current?.abort();
    current = undefined;
  }

  function startServers() {
    clearTimeout(startTimer);
    scheduled.value = false;
    const session = current;
    if (!session || !online.value) return;
    for (const source of sources.value) {
      if (!pages.has(sourceKey(source))) void searchSource(source, session);
    }
  }

  function reset(search: string, repository: Repository | undefined) {
    stop();
    clearReaderPin();
    // Leave the previous query's rows up until this query has its own.
    const shownJmap = jmap.value;
    const shownImap = matchingImap.value;
    activeQuery = search;
    activeRepo = repository;
    pages.clear();
    localJmap.clear();
    localMore.clear();
    imap.value = [];
    if (!search || !repository) return;
    const session = current = new AbortController();
    imap.value = shownImap;
    void readImapCache(session).catch(() => { if (session === current) imap.value = []; });
    for (const source of sources.value) {
      if (source.kind !== 'jmap') continue;
      localJmap.set(source.id, shownJmap.filter(({ row }) => row.account_id === source.id));
      void loadLocalJmap(source, session).catch(() => { if (session === current) localJmap.delete(source.id); });
    }
    if (online.value) {
      scheduled.value = true;
      startTimer = setTimeout(startServers, 300);
    }
  }

  function refresh() {
    const session = current;
    if (!session) return;
    const failed = sources.value.filter((source) => {
      const page = pages.get(sourceKey(source));
      return page?.failed || page?.incomplete;
    });
    for (const source of failed.length ? failed : sources.value) {
      if (!pages.get(sourceKey(source))?.pending) void searchSource(source, session);
    }
  }

  function loadMore() {
    const session = current;
    if (!session) return;
    if (online.value) {
      for (const source of sources.value) void searchSource(source, session, true);
      return;
    }
    for (const source of sources.value) {
      if (source.kind === 'jmap' && localMore.delete(source.id)) void loadLocalJmap(source, session, true).catch(() => {});
    }
  }

  function clearReaderPin() {
    pinnedJmap.value = undefined;
    pinnedImap.value = undefined;
  }

  function pinJmap(hit: JmapMailSearchHit | undefined) {
    pinnedJmap.value = hit;
    pinnedImap.value = undefined;
  }

  function pinImap(location: ImapMessageLocation) {
    pinnedImap.value = location;
    pinnedJmap.value = undefined;
    if (current) void readImapCache(current).catch(() => {});
  }

  watch([query, repo], ([search, repository]) => reset(search, repository), { immediate: true });
  watch(() => sources.value.map(sourceKey).join('|'), () => {
    const session = current;
    if (!session) return;
    const ids = new Set(sources.value.map(sourceKey));
    for (const key of pages.keys()) if (!ids.has(key)) pages.delete(key);
    for (const source of sources.value) {
      if (source.kind === 'jmap' && !localJmap.has(source.id)) void loadLocalJmap(source, session).catch(() => {});
    }
    if (online.value) {
      clearTimeout(startTimer);
      startTimer = setTimeout(startServers, 300);
    }
  });
  watch(online, (connected) => {
    if (!activeQuery || !activeRepo) return;
    stop();
    const session = current = new AbortController();
    if (connected) refresh();
    else {
      for (const [key, page] of pages) pages.set(key, { ...page, pending: false });
      void readImapCache(session).catch(() => {});
      for (const source of sources.value) {
        if (source.kind === 'jmap' && !localJmap.has(source.id)) void loadLocalJmap(source, session).catch(() => {});
      }
    }
  });
  onScopeDispose(stop);
  return {
    jmap, imap: matchingImap, loading, problems, canLoadMore, loadMore, refresh, refreshCache, startServers,
    clearReaderPin, pinJmap, pinImap,
  };
}
