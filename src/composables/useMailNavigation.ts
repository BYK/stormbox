import { inject, onBeforeUnmount, onMounted, provide, shallowRef, type InjectionKey } from 'vue';

export type AppSpace = 'mail' | 'attention' | 'contacts';
export type FolderListLocation =
  | { kind: 'native'; folderId: number | null }
  | { kind: 'threaded'; folderId: number }
  | { kind: 'unified' }
  | { kind: 'imap'; accountId: string; path: string; threaded?: boolean };
export type SearchListLocation = {
  kind: 'search';
  query: string;
  returnTo: { space: 'mail'; list: FolderListLocation } | { space: 'attention'; filter?: AttentionFilter };
};
export type MailListLocation = FolderListLocation | SearchListLocation;
export type ReaderLocation = { key: string; thread?: boolean; folderId?: number; columnId?: string; jmapLimit?: number; searchAccountId?: number };
export type AttentionFilter = 'attention' | 'updates' | 'handled';
export type MailLocation = { space: 'mail'; list: MailListLocation; reader?: ReaderLocation };
export type AttentionLocation = { space: 'attention'; filter?: AttentionFilter; reader?: ReaderLocation };
export type AppLocation = MailLocation | AttentionLocation | { space: 'contacts'; reader?: never };

type Entry = { owner: number; index: number; readerDepth: number; searchDepth?: number; location: AppLocation };
const STATE_KEY = 'stormboxNavigation';
const context: InjectionKey<ReturnType<typeof createMailNavigation>> = Symbol('mail-navigation');

function historyEntry(state: unknown, owner: number | null): Entry | undefined {
  const entry = (state as Record<string, Entry> | null)?.[STATE_KEY];
  if (owner != null && entry?.owner === owner) return entry;
}

function writeEntry(entry: Entry, push: boolean) {
  const url = new URL(location.href);
  if (!url.searchParams.has('google_imap')) {
    const target = entry.location;
    const view = target.space !== 'mail' ? target.space : target.list.kind === 'unified' ? 'unified' : null;
    if (view) url.searchParams.set('view', view);
    else if (['attention', 'contacts', 'unified'].includes(url.searchParams.get('view') ?? '')) url.searchParams.delete('view');
  }
  const state = { ...history.state, [STATE_KEY]: entry };
  if (push) history.pushState(state, '', url);
  else history.replaceState(state, '', url);
}

function createMailNavigation(owner: () => number | null, onRestore: (target: AppLocation) => void,
  allowRestore: (target: AppLocation) => boolean | Promise<boolean>) {
  const current = shallowRef<AppLocation>();
  const restored = shallowRef<AppLocation>();
  let entry: Entry | undefined;
  let popSequence = 0;
  let checkingHistory = false;
  let returning = false;
  let closing = false;

  function restore(target: AppLocation) {
    restored.value = target;
    onRestore(target);
  }

  function initialize(fallback: AppLocation, preferFallback = false) {
    const id = owner();
    if (id == null || entry?.owner === id) return;
    const saved = preferFallback ? undefined : historyEntry(history.state, id);
    entry = saved ?? { owner: id, index: 0, readerDepth: 0, location: fallback };
    current.value = entry.location;
    if (saved) restore(saved.location);
    else writeEntry(entry, false);
  }

  function visit(target: AppLocation) {
    if (checkingHistory || closing || returning) return false;
    record(target);
    restore(target);
    return true;
  }

  function record(target: AppLocation, mode: 'push' | 'replace' = 'push') {
    const id = owner();
    if (id == null || checkingHistory || returning || closing) return;
    const previous = entry?.owner === id ? entry : undefined;
    if (previous && JSON.stringify(previous.location) === JSON.stringify(target)) return;
    const push = mode === 'push' && previous != null;
    entry = {
      owner: id,
      index: (previous?.index ?? 0) + Number(push),
      readerDepth: target.reader ? (previous?.readerDepth ?? 0) + Number(push) : 0,
      ...(target.space === 'mail' && target.list.kind === 'search' && {
        searchDepth: (previous?.searchDepth ?? 0) + Number(push),
      }),
      location: target,
    };
    current.value = target;
    restored.value = undefined;
    writeEntry(entry, push);
  }

  function closeReader() {
    if (closing) return true;
    if (!entry?.location.reader || entry.owner !== owner() || entry.readerDepth === 0) return false;
    closing = true;
    history.go(-entry.readerDepth);
    return true;
  }

  function closeSearch() {
    const target = entry?.location;
    if (!target || target.space !== 'mail' || target.list.kind !== 'search') return false;
    if (closing) return true;
    if (entry?.searchDepth) {
      closing = true;
      history.go(-entry.searchDepth);
    } else {
      record(target.list.returnTo, 'replace');
      restore(target.list.returnTo);
    }
    return true;
  }

  function reset() {
    entry = undefined;
    current.value = undefined;
    restored.value = undefined;
    closing = false;
    checkingHistory = false;
    returning = false;
    popSequence += 1;
  }

  async function pop(event: PopStateEvent) {
    const sequence = ++popSequence;
    closing = false;
    checkingHistory = false;
    const destination = historyEntry(event.state, owner());
    if (returning && destination?.index === entry?.index) {
      returning = false;
      return;
    }
    if (!destination || !entry) return;
    const decision = allowRestore(destination.location);
    checkingHistory = typeof decision !== 'boolean';
    const allowed = typeof decision === 'boolean' ? decision : await decision;
    if (sequence !== popSequence) return;
    checkingHistory = false;
    if (!allowed) {
      if (destination.index !== entry.index) {
        returning = true;
        history.go(entry.index - destination.index);
      }
      return;
    }
    entry = destination;
    current.value = destination.location;
    restore(destination.location);
  }

  onMounted(() => window.addEventListener('popstate', pop));
  onBeforeUnmount(() => {
    window.removeEventListener('popstate', pop);
    reset();
  });
  return { current, restored, initialize, record, visit, closeReader, closeSearch, reset };
}

export function provideMailNavigation(...args: Parameters<typeof createMailNavigation>) {
  const navigation = createMailNavigation(...args);
  provide(context, navigation);
  return navigation;
}

export function useMailNavigation() {
  return inject(context, null);
}
