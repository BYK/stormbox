<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import { useOnline, useTitle } from '@vueuse/core';
import { Bug, Lightbulb, Moon, Plus, Sun, X } from '@lucide/vue';
import AppButton from './components/AppButton.vue';
import mailGlyph from './assets/icons/tb-mail-glyph.svg?raw';

import { useColumnResize } from './composables/useColumnResize';
import {
  DIRECTORY_COLUMN_MIN_WIDTHS,
  DIRECTORY_RESIZER_WIDTH,
} from './composables/useDirectoryColumnResize';
import { useThunderbirdShortcuts } from './composables/useThunderbirdShortcuts';
import { useImapInboxUnread } from './composables/useImapInboxUnread';
import { useInboxFavicon } from './composables/useInboxFavicon';
import { useInlineReading } from './composables/useInlineReading';
import { MAIL_SEARCH_QUERY_LIMIT } from './utils/mail-search-query';
import { provideMailNavigation, type AppLocation, type AppSpace, type FolderListLocation } from './composables/useMailNavigation';
import { getRepositoryAsync } from './composables/useRepository';
import { CACHED_ACCOUNT_KEY, readCachedAccount } from './pwa/cached-account';
import { APP_TITLE } from './app-config';
import { BUG_REPORT_URL, FEEDBACK_URL } from './defines';

import { useAuthStore } from './stores/auth-store';
import { useMailStore } from './stores/mail-store';
import {
  MESSAGE_COLUMN_MIN_WIDTH,
  MESSAGE_COLUMN_RESIZER_WIDTH,
  useMessageColumnsStore,
} from './stores/message-columns-store';
import { useContactsStore } from './stores/contacts-store';
import { provideContactPhotos } from './composables/useSenderAvatars';
import { COMPOSE_PRESENTATION, useComposeStore } from './stores/compose-store';
import { useSettingsStore } from './stores/settings-store';
import { AUTH_STATE } from './constants/states';
import type { Palette, Theme } from './constants/settings';
import { shortcutAria, shortcutHint } from './constants/shortcuts';

import AppSpaces from './components/AppSpaces.vue';
import UnifiedAttention from './components/UnifiedAttention.vue';
import ImapMail from './components/ImapMail.vue';
import { GOOGLE_IMAP_RETURN_SPACE } from './sync/backends/imap/attention-relay';
import { onWebPushOpenAttention } from './push/client';
import LoginGate from './components/LoginGate.vue';
import PlannedMaintenanceNotice from './components/PlannedMaintenanceNotice.vue';
import FolderTree from './components/FolderTree.vue';
import MailAccountLabel from './components/MailAccountLabel.vue';
import MessageColumns from './components/MessageColumns.vue';
import MessageView from './components/MessageView.vue';
import ComposeManager from './components/ComposeManager.vue';
import ContactsView from './components/ContactsView.vue';
import StorageUsageBar from './components/StorageUsageBar.vue';
import StoreErrorToast from './components/StoreErrorToast.vue';
import BulkOperationOverlay from './components/BulkOperationOverlay.vue';
import AppDrawer from './components/AppDrawer.vue';
import ComposeFab from './components/ComposeFab.vue';
import TopNavMenu from './components/TopNavMenu.vue';
import AccountAvatarMenu from './components/AccountAvatarMenu.vue';
import WelcomeModal from './components/WelcomeModal.vue';
import MailRulesDialog from './components/MailRulesDialog.vue';
import SpotlightOverlay from './components/SpotlightOverlay.vue';
import FeatureBeaconLayer from './components/FeatureBeaconLayer.vue';
import FeatureBeaconMenu from './components/FeatureBeaconMenu.vue';
import { useFeatureSpotlight } from './composables/useFeatureSpotlight';
import { createSpotlightScripts } from './composables/featureSpotlightScripts';
import { useTagManagerRequest } from './composables/useTagManagerRequest';
import type { SpotlightId } from './constants/feature-tour';
import { beaconById, type BeaconId } from './constants/feature-beacons';
import { useFeatureBeaconsStore } from './stores/feature-beacons-store';
import SettingsDialog from './components/settings/SettingsDialog.vue';
import TagManagerDialog from './components/tags/TagManagerDialog.vue';

const authStore = useAuthStore();
const mailStore = useMailStore();
const columnsStore = useMessageColumnsStore();
const contactsStore = useContactsStore();
provideContactPhotos(() => contactsStore.contacts);
const composeStore = useComposeStore();
const settingsStore = useSettingsStore();
const beaconStore = useFeatureBeaconsStore();
const readInPlace = useInlineReading();
const messageColumns = ref<InstanceType<typeof MessageColumns> | null>(null);
const nativeReader = ref<InstanceType<typeof MessageView> | null>(null);

interface ContactsViewHandle {
  requestFilterChange: (next: string) => Promise<boolean>;
  requestLeave: () => Promise<boolean>;
}

const initialQuery = new URLSearchParams(window.location.search);
const googleReturningToMail = initialQuery.has('google_imap')
  && window.sessionStorage.getItem(GOOGLE_IMAP_RETURN_SPACE) === 'mail';
const space = ref<AppSpace>(initialQuery.get('view') === 'contacts' ? 'contacts'
  : initialQuery.get('view') === 'attention' && !googleReturningToMail ? 'attention' : 'mail');
const imapMail = ref<InstanceType<typeof ImapMail>>();
const imapFolderNav = ref<HTMLElement | null>(null);
const unifiedInboxNav = ref<HTMLElement | null>(null);
const imapFolderSelected = ref(false);
const imapDetailVisible = ref(false);

function selectImapFolder(selected: boolean) {
  imapFolderSelected.value = selected;
  if (!selected) return;
  mailStore.selectMessage(null);
  mailStore.clearSelection();
  if (singleColumnLayout.value) folderListHidden.value = true;
}
const contactsViewEl = ref<ContactsViewHandle | null>(null);
// ContactsView teleports its address-book rail into this shell element so the
// rail shares the folder list's slot, width, toggle, and drawer (CT-1.3).
const CONTACTS_SIDEBAR_ID = 'contacts-sidebar';
const contactsDetailVisible = ref(false);
const sidebarLabel = computed(() =>
  space.value === 'contacts' ? 'address book list' : 'folder list');
const quickFilterQuery = ref('');
const quickFilterPlaceholder = computed(() =>
  space.value === 'contacts' ? 'Filter contacts or identities' : 'Search mail',
);
const quickFilterAriaLabel = computed(() =>
  space.value === 'contacts'
    ? 'Filter contacts or identities by name or email address'
    : 'Search mail across accounts',
);
const shortcutScheme = computed(() => settingsStore.get('shortcutScheme'));
// The badge shows the scheme's first key; aria lists every binding.
const quickFilterShortcutLabel = computed(() =>
  shortcutHint('quickFilter', shortcutScheme.value)?.split(' or ')[0] ?? '');
const quickFilterAriaShortcut = computed(() =>
  shortcutAria('quickFilter', shortcutScheme.value) ?? undefined);

const isOnline = useOnline();
const offlineSignInRequested = ref(false);
const showLogin = computed(() => authStore.databaseUnavailable || (authStore.status !== AUTH_STATE.CONNECTED
  && (offlineSignInRequested.value || (!authStore.isOfflineSession && !authStore.isRestoringCachedSession))));
const reconnecting = computed(() => authStore.isOfflineSession
  && [AUTH_STATE.CONNECTING, AUTH_STATE.OIDC_LOADING].some((state) => state === authStore.status));

watch(isOnline, (online) => {
  if (!online) offlineSignInRequested.value = false;
  else if (authStore.isOfflineSession) void authStore.reconnectCachedSession();
  else if (authStore.status === AUTH_STATE.IDLE) void authStore.initialize();
});
watch(() => authStore.isOfflineSession, (cached) => {
  if (!cached) offlineSignInRequested.value = false;
});
watch([() => authStore.accountId, isOnline], ([ownerId, online], _previous, onCleanup) => {
  if (ownerId == null || !online) return;
  let current = true;
  onCleanup(() => { current = false; });
  void getRepositoryAsync().then(async (repo) => {
    if (current) await repo.resumeAttentionImapActions(ownerId);
  }).catch((error) => authStore.reportDatabaseError(error));
}, { immediate: true });

async function restoreOfflineConnection() {
  if (!await authStore.reconnectCachedSession() && authStore.isOfflineSession && isOnline.value) {
    offlineSignInRequested.value = true;
  }
}

const imapInboxUnread = useImapInboxUnread(() => showLogin.value ? null : authStore.accountId);
const inboxUnread = computed(() => showLogin.value
  ? 0
  : (Number(mailStore.inbox?.unread_emails) || 0) + imapInboxUnread.value);

const accountLabel = computed(() =>
  authStore.username || authStore.serverHostname,
);
const documentTitle = computed(() => {
  const username = authStore.username?.trim();
  const accountTitle = username ? `${APP_TITLE} - ${username}` : APP_TITLE;
  return inboxUnread.value > 0 ? `(${inboxUnread.value}) ${accountTitle}` : accountTitle;
});
useTitle(documentTitle, { restoreOnUnmount: false });
useInboxFavicon(() => inboxUnread.value);

type ResizePane = 'folderList';

const RESIZE_STORAGE_KEY = 'stormbox.mailColumnWidths.v1';
const SPACE_RAIL_WIDTH = 56;
const RESIZER_WIDTH = 6;
const COMPACT_READING_WIDTH = 1024;
const SINGLE_COLUMN_WIDTH = 640;
const FOLDER_LIST_TRANSITION_MS = 360;
const MESSAGE_VIEW_PRELOAD_MS = 50;
const DEFAULT_COLUMN_WIDTHS = {
  folderList: 240,
};
const MIN_COLUMN_WIDTHS = {
  folderList: 180,
  messageList: MESSAGE_COLUMN_MIN_WIDTH,
  messageView: 240,
};
const MAX_COLUMN_WIDTHS = {
  folderList: 420,
};
const shellEl = ref<HTMLElement | null>(null);
const quickFilterInputEl = ref<HTMLInputElement | null>(null);
const theme = computed<Theme>(() => settingsStore.get('theme'));
const appliedTheme = ref<'dark' | 'light'>(resolveTheme(theme.value));
applyTheme(theme.value);
watch(theme, (value) => applyTheme(value));
const palette = computed<Palette>(() => settingsStore.get('palette'));
applyPalette(palette.value);
watch(palette, (value) => applyPalette(value));
const themeToggleLabel = computed(() =>
  appliedTheme.value === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
const folderListWidth = ref(DEFAULT_COLUMN_WIDTHS.folderList);
const folderListHidden = ref(false);
const showWelcomeModal = ref(false);
const showSettingsDialog = ref(false);
const showMailRules = ref(false);
/** The tag manager opens on request from the sidebar's Tags heading and the tag menus. */
const showTagManager = ref(false);
const tagManagerRequest = useTagManagerRequest();
watch(tagManagerRequest.requested, () => {
  showTagManager.value = true;
});
const spotlight = useFeatureSpotlight(() => createSpotlightScripts({
  composeStore,
  currentSpace: () => space.value === 'contacts' ? 'contacts' : 'mail',
  changeSpace: requestSpaceChange,
  reducedMotion: () => spotlight.reducedMotion.value,
}));
const {
  active: activeSpotlight,
  progress: spotlightProgress,
  targets: spotlightTargets,
  stage: spotlightStage,
  pointer: spotlightPointer,
  dim: spotlightDim,
  reducedMotion: spotlightReducedMotion,
} = spotlight;
// Dialogs the tour opens teleport to <body>, outside the shell, so they read
// the spotlight state from a body class (see the folder manager rule below).
watch(activeSpotlight, (id) => {
  document.body.classList.toggle('spotlighting', id != null);
}, { immediate: true });
// With 'system' the OS decides, so a manual light/dark button would fight it.
const showThemeToggle = computed(() => theme.value !== 'system');
const messageViewMaximized = ref(false);
// Modal dialogs own the keyboard: a single-letter mail shortcut must not
// archive or delete the selection behind them, or move focus out of them.
// An open beacon card counts as one.
const shortcutsEnabled = computed(() =>
  !showLogin.value
  && (!messageViewMaximized.value || composeStore.isExpanded)
  && !showWelcomeModal.value
  && !showSettingsDialog.value
  && !showTagManager.value
  && !showMailRules.value
  && beaconStore.openId == null,
);
// Beacon dots would sit on top of these dialogs' scrims.
const showFeatureBeacons = computed(() =>
  !showWelcomeModal.value && !showSettingsDialog.value && !showTagManager.value && !showMailRules.value);
const windowWidth = ref(typeof window === 'undefined' ? COMPACT_READING_WIDTH : window.innerWidth);
const wantsMessageDetailView = computed(() =>
  !imapFolderSelected.value && mailStore.selectedMessageId != null && mailStore.selectedIds.size === 0,
);
const showInlineMessageView = computed(() => wantsMessageDetailView.value
  && readInPlace.value && !messageViewMaximized.value
  && columnsStore.columns.some((column) => column.folderId != null && column.folderId === mailStore.openMessageFolderId));
const inlineReaderTarget = computed(() => showInlineMessageView.value ? messageColumns.value?.inlineReaderTarget ?? null : null);
// Multi-select never opens the message view: the bulk actions live in
// the message list header, so a checkbox selection hides the reading
// pane entirely (and works the same in single-column layouts).
const showMessageView = computed(() => wantsMessageDetailView.value && !showInlineMessageView.value);
const displayedMessageView = ref(
  showMessageView.value && !(space.value === 'mail' && windowWidth.value < COMPACT_READING_WIDTH),
);
watch(() => mailStore.selectedMessageId, () => {
  messageViewMaximized.value = false;
});
watch(displayedMessageView, (visible) => {
  if (!visible) messageViewMaximized.value = false;
  else if (shouldUseSingleMailColumn.value) nativeReader.value?.focusReader?.();
}, { flush: 'post' });

function closeInlineMessage() {
  const list = inlineReaderTarget.value?.closest<HTMLElement>('.msg-list__scroller');
  if (!navigation.closeReader()) mailStore.selectMessage(null);
  mailStore.clearSelection();
  list?.focus({ preventScroll: true });
}

let lastMailList: FolderListLocation | undefined;
let applyingNavigation: AppLocation | undefined;
let contactsLeave: Promise<boolean> | undefined;
const nativeList = () => ({ kind: 'native' as const, folderId: mailStore.currentFolderId });
const navigation = provideMailNavigation(() => authStore.accountId, applyNavigation, (target) => allowSpaceChange(target.space));

function allowSpaceChange(next: AppSpace) {
  if (space.value !== 'contacts' || next === 'contacts' || !contactsViewEl.value) return true;
  if (contactsLeave) return contactsLeave;
  const decision = contactsViewEl.value.requestLeave();
  contactsLeave = decision;
  const clear = () => { if (contactsLeave === decision) contactsLeave = undefined; };
  void decision.then(clear, clear);
  return decision;
}

function applyNavigation(target: AppLocation) {
  showSettingsDialog.value = false;
  const previousSpace = space.value;
  const wasReadingNative = previousSpace === 'mail' && !imapFolderSelected.value && mailStore.selectedMessageId != null;
  applyingNavigation = target;
  space.value = target.space;
  if (target.space === 'mail' && target.list.kind === 'search') quickFilterQuery.value = target.list.query;
  else if (target.space !== 'contacts') quickFilterQuery.value = '';
  if (target.space === 'mail' && target.list.kind === 'native') {
    const folderId = target.list.folderId;
    const select = () => {
      if (applyingNavigation !== target) return;
      if (imapFolderSelected.value) imapMail.value?.clearFolder(false);
      if (folderId != null && folderId !== mailStore.currentFolderId) mailStore.selectFolder(folderId);
      const id = Number(target.reader?.key);
      const readerFolderId = target.reader?.folderId ?? folderId;
      if (target.reader) {
        const columns = columnsStore.columns.filter((column) => column.folderId === readerFolderId);
        const column = columns.find(({ id }) => id === target.reader?.columnId) ?? columns[0];
        if (column) columnsStore.lastActiveColumnId = column.id;
      }
      mailStore.selectMessage(Number.isSafeInteger(id) ? id : null, readerFolderId);
      mailStore.clearSelection();
    };
    // Attention releases its JMAP reader when the space unmounts.
    if (previousSpace === 'attention') void nextTick(select).then(finish);
    else { select(); void nextTick(finish); }
  } else {
    void nextTick(finish);
  }
  function finish() {
    if (applyingNavigation !== target) return;
    applyingNavigation = undefined;
    if (wasReadingNative && target.space === 'mail' && target.list.kind === 'native' && !target.reader) {
      messageColumns.value?.focusActiveList();
    }
  }
}

watch(navigation.current, (target, previous) => {
  if (target?.space === 'mail' && target.list.kind === 'search') return;
  if (previous?.space === 'mail' && previous.list.kind === 'search') quickFilterQuery.value = '';
  if (target?.space === 'mail' && target.list.kind !== 'search') lastMailList = target.list;
}, { flush: 'sync' });

const mailSearchActive = computed(() => {
  const target = navigation.current.value;
  return target?.space === 'mail' && target.list.kind === 'search';
});

watch(() => authStore.accountId, (owner, previous) => {
  if (owner == null || (previous != null && previous !== owner)) {
    navigation.reset();
    lastMailList = undefined;
  }
  if (owner == null) return;
  const target: AppLocation = space.value !== 'mail' ? { space: space.value }
    : { space: 'mail', list: initialQuery.get('view') === 'unified' ? { kind: 'unified' } : nativeList() };
  navigation.initialize(target, initialQuery.has('google_imap'));
}, { immediate: true });

watch([() => mailStore.currentFolderId, () => mailStore.selectedMessageId, () => mailStore.openMessageFolderId],
  ([folderId, id, folder], [previousFolder]) => {
  if (applyingNavigation || space.value !== 'mail' || imapFolderSelected.value) return;
  const current = navigation.current.value;
  if (current?.space !== 'mail' || current.list.kind !== 'native') return;
  if (current.list.folderId === folderId && current.reader?.key === (id == null ? undefined : String(id))
    && (id == null || current.reader?.folderId === (folder ?? undefined))) return;
  const reader = id == null ? undefined : { key: String(id), ...(folder != null && { folderId: folder }),
    ...(current.reader?.columnId && { columnId: current.reader.columnId }) };
  const push = previousFolder != null && folderId !== previousFolder;
  navigation.record({ space: 'mail', list: nativeList(), ...(reader && { reader }) }, push ? 'push' : 'replace');
}, { flush: 'post' });
const singleColumnLayout = computed(() => windowWidth.value < SINGLE_COLUMN_WIDTH);
const shouldUseSingleMailColumn = computed(() =>
  space.value === 'mail'
  && showMessageView.value
  && singleColumnLayout.value,
);
const displayedMessageList = computed(() =>
  !(space.value === 'mail' && shouldUseSingleMailColumn.value),
);
let messageViewTimer: number | null = null;
let responsiveFolderListHidden = false;

// Width the columns area asks for: every column plus the handle after
// each one (the last handle exists only beside the reading pane). The
// grid track caps it so the reading pane keeps its minimum; the area
// then scrolls horizontally.
const messageColumnsWidth = computed(() => {
  const columns = columnsStore.columns;
  const resizers = Math.max(0, columns.length - 1) + (displayedMessageView.value ? 1 : 0);
  return columns.reduce((sum, column) => sum + column.width, 0)
    + resizers * MESSAGE_COLUMN_RESIZER_WIDTH;
});

const shellStyle = computed(() => ({
  '--folder-list-width': `${folderListWidth.value}px`,
  '--message-columns-width': `${messageColumnsWidth.value}px`,
  '--message-list-min-width': `${MIN_COLUMN_WIDTHS.messageList}px`,
  '--message-view-min-width': `${MIN_COLUMN_WIDTHS.messageView}px`,
  '--column-resizer-width': `${RESIZER_WIDTH}px`,
  '--folder-list-transition-ms': `${FOLDER_LIST_TRANSITION_MS}ms`,
}));

const {
  activeResizePane,
  clampPane,
  onResizeHandleKeydown,
  startColumnResize,
} = useColumnResize<ResizePane>({
  panes: {
    folderList: {
      get: () => folderListWidth.value,
      max: () => maxFolderListWidth(),
      min: () => MIN_COLUMN_WIDTHS.folderList,
      set: (width) => {
        folderListWidth.value = width;
      },
      storageKey: 'folderList',
    },
  },
  storageKey: RESIZE_STORAGE_KEY,
});

useThunderbirdShortcuts({
  space,
  enabled: computed(() => space.value !== 'attention' && shortcutsEnabled.value),
  focusQuickFilter: focusQuickFilterInput,
  composeNew: startCompose,
  imapFolderActive: imapFolderSelected,
});

let appMounted = false;
let removePushListener: (() => void) | undefined;

function onCachedAccountChange(event: StorageEvent) {
  if (event.storageArea !== localStorage || (event.key != null && event.key !== CACHED_ACCOUNT_KEY)) return;
  const cached = readCachedAccount();
  const removed = event.newValue == null;
  if ((removed && authStore.isRestoringCachedSession) || (authStore.accountId != null
      && (removed || cached?.id !== authStore.accountId))) authStore.expireCachedAccount();
}

onMounted(async () => {
  appMounted = true;
  removePushListener = onWebPushOpenAttention(() => { void requestSpaceChange('attention'); });
  applyTheme(theme.value);
  applyPalette(palette.value);
  watchSystemTheme();
  applyResponsiveLayout();
  clampColumnWidths();
  window.addEventListener('resize', onWindowResize);
  window.addEventListener('storage', onCachedAccountChange);

  await settingsStore.attach().catch((error) => {
    console.warn('[app] settings attach failed', error);
    authStore.reportDatabaseError(error);
  });
  if (!appMounted || authStore.databaseUnavailable) return;
  await authStore.initialize();
  if (!appMounted || authStore.databaseUnavailable) return;
  try {
    await mailStore.attach();
    if (!appMounted) return;
    await contactsStore.attach();
    if (!appMounted) return;
    await composeStore.attach();
  } catch (error) {
    if (!authStore.reportDatabaseError(error)) throw error;
  }
});

onBeforeUnmount(() => {
  appMounted = false;
  removePushListener?.();
  clearMessageViewTimer();
  window.removeEventListener('resize', onWindowResize);
  window.removeEventListener('storage', onCachedAccountChange);
  unwatchSystemTheme();
  settingsStore.detach();
});

watch(showMessageView, () => {
  applyResponsiveLayout();
  clampColumnWidths();
});

let contactFilterGeneration = 0;
let contactFilterTransition: Promise<boolean> | null = null;

watch(space, () => {
  contactFilterGeneration += 1;
  if (!mailSearchActive.value) quickFilterQuery.value = '';
  if (space.value !== 'contacts') contactsDetailVisible.value = false;
  applyResponsiveLayout();
  clampColumnWidths();
});

watch([contactsDetailVisible, imapDetailVisible], () => {
  applyResponsiveLayout();
  clampColumnWidths();
});

watch(folderListHidden, () => {
  clampColumnWidths();
});

// Another column needs its minimum beside the folder list.
watch(() => columnsStore.columns.length, () => {
  clampColumnWidths();
});

watch(() => authStore.status, (status) => {
  if (status === AUTH_STATE.CONNECTED) return;
  showWelcomeModal.value = false;
  beaconStore.reset();
  void spotlight.cancel();
}, { immediate: true });

// Onboarding reads the synced `onboarding` setting, so it waits until the
// connected account's settings have been pulled (OB-6.1).
watch(
  () => authStore.status === AUTH_STATE.CONNECTED
    && authStore.accountId != null
    && settingsStore.readyAccountId === authStore.accountId,
  (ready) => {
    if (ready) maybeShowOnboardingModal();
  },
  { immediate: true },
);

const composeDisabled = computed(() => imapFolderSelected.value && !imapMail.value?.canCompose);
const composeDocked = computed(() => composeStore.sessions.some(
  (session) => session.presentation === COMPOSE_PRESENTATION.MINIMIZED,
));
const showComposeFab = computed(() => !composeStore.isExpanded
  && !messageViewMaximized.value
  // The phone sidebar drawer carries its own New Message button.
  && !(space.value === 'mail' && singleColumnLayout.value && !folderListHidden.value));

function startCompose() {
  if (imapFolderSelected.value) imapMail.value?.startCompose();
  else composeStore.open();
}

function setQuickFilterQuery(event: Event) {
  const next = (event.target as HTMLInputElement | null)?.value ?? '';
  void updateQuickFilterQuery(next);
}

function clearQuickFilterQuery() {
  void updateQuickFilterQuery('');
}

function focusQuickFilterInput() {
  quickFilterInputEl.value?.focus();
  quickFilterInputEl.value?.select();
}

async function updateQuickFilterQuery(next: string) {
  if (space.value === 'contacts' && contactsViewEl.value) {
    if (next === quickFilterQuery.value && !contactFilterTransition) return;
    const generation = ++contactFilterGeneration;
    const transition = contactFilterTransition
      ?? contactsViewEl.value.requestFilterChange(next);
    contactFilterTransition = transition;
    let allowed: boolean;
    try {
      allowed = await transition;
    } finally {
      if (contactFilterTransition === transition) {
        contactFilterTransition = null;
      }
    }
    if (generation !== contactFilterGeneration || space.value !== 'contacts') {
      return;
    }
    if (!allowed) {
      await nextTick();
      if (quickFilterInputEl.value) {
        quickFilterInputEl.value.value = quickFilterQuery.value;
      }
      return;
    }
    quickFilterQuery.value = next;
    return;
  }
  if (next === quickFilterQuery.value) return;
  quickFilterQuery.value = next;
  const query = next.trim();
  const target = navigation.current.value;
  if (!target || target.space === 'contacts' || authStore.accountId == null) return;
  if (!query) {
    navigation.closeSearch();
    return;
  }
  if (target.space === 'mail' && target.list.kind === 'search') {
    if (query !== target.list.query) navigation.record({ space: 'mail', list: { ...target.list, query } }, 'replace');
    return;
  }
  const returnTo = target.space === 'attention'
    ? { space: 'attention' as const, filter: target.filter }
    : { space: 'mail' as const, list: lastMailList ?? nativeList() };
  if (space.value === 'mail') mailStore.selectMessage(null);
  navigation.visit({ space: 'mail', list: { kind: 'search', query, returnTo } });
}

/** Resolves true once `next` is the active space; false if leaving was refused. */
async function requestSpaceChange(next: string): Promise<boolean> {
  if (next !== 'mail' && next !== 'contacts' && next !== 'attention') return false;
  if (next === space.value) {
    if (next === 'mail') navigation.closeSearch();
    return true;
  }
  const allowed = allowSpaceChange(next);
  if (!(typeof allowed === 'boolean' ? allowed : await allowed)) return false;
  const target: AppLocation = next === 'mail' ? { space: 'mail', list: lastMailList ?? nativeList() } : { space: next };
  if (!navigation.visit(target)) return false;
  quickFilterQuery.value = '';
  return true;
}

function toggleFolderList() {
  folderListHidden.value = !folderListHidden.value;
  responsiveFolderListHidden = false;
}

function toggleTheme() {
  const nextTheme = appliedTheme.value === 'dark' ? 'light' : 'dark';
  void settingsStore.update({ theme: nextTheme }).catch((error) => {
    console.warn('[app] theme update failed', error);
  });
}

// Welcome for a new user; feature beacons for one who dismissed Welcome
// and has beacons left unseen.
function maybeShowOnboardingModal() {
  beaconStore.adoptLegacyState();
  if (!beaconStore.welcomeDismissed) {
    showWelcomeModal.value = true;
    return;
  }
  showWelcomeModal.value = false;
  beaconStore.arm();
}

function dismissWelcomeModal() {
  showWelcomeModal.value = false;
  void spotlight.cancel();
  beaconStore.dismissWelcome();
}

function showWelcomeModalAgain() {
  showSettingsDialog.value = false;
  if (authStore.status === AUTH_STATE.CONNECTED) {
    beaconStore.close();
    showWelcomeModal.value = true;
  }
}

// Brings a beacon's control on screen (opens the composer, switches space,
// shows the sidebar) before opening its card; the layer then waits for the
// anchor to mount (OB-5.3). A space change the user refuses (leaving dirty
// Contacts) leaves the card closed rather than pinning it to nothing.
async function revealBeacon(id: BeaconId): Promise<void> {
  const beacon = beaconById(id);
  switch (beacon.surface) {
    case 'spacesRail':
      break;
    case 'mailSidebar':
      if (!await requestSpaceChange('mail')) return;
      // The compact layouts may have hidden the folder list.
      if (folderListHidden.value) toggleFolderList();
      break;
    case 'mailList':
      if (!await requestSpaceChange('mail')) return;
      // The single-column layout shows the list or the open message.
      if (!displayedMessageList.value) mailStore.selectMessage(null);
      break;
    case 'composer': {
      const expanded = composeStore.sessions.find(
        (session) => session.presentation === COMPOSE_PRESENTATION.EXPANDED,
      );
      if (!expanded) {
        const minimized = composeStore.sessions.find(
          (session) => session.presentation === COMPOSE_PRESENTATION.MINIMIZED,
        );
        if (minimized) composeStore.restore(minimized.id);
        else composeStore.open();
      }
      break;
    }
    case 'contacts':
      if (!await requestSpaceChange('contacts')) return;
      break;
    default: {
      const exhaustive: never = beacon.surface;
      throw new Error(`Unhandled beacon surface ${String(exhaustive)}`);
    }
  }
  beaconStore.open(id);
}

function runSpotlight(id: SpotlightId) {
  void spotlight.run(id);
}

function cancelSpotlight() {
  void spotlight.cancel();
}

function onWindowResize() {
  windowWidth.value = window.innerWidth;
  applyResponsiveLayout();
  clampColumnWidths();
}

// The active space's detail pane: the message view in Mail, the contact,
// identity, or address-book pane in Contacts. Both collapse the sidebar in
// the compact layout (R-10.2, CT-1.3).
function detailPaneVisible() {
  return space.value === 'contacts' ? contactsDetailVisible.value : showMessageView.value || imapDetailVisible.value;
}

function applyResponsiveLayout() {
  const compactLayout = windowWidth.value < COMPACT_READING_WIDTH;
  const shouldHideFolderList = singleColumnLayout.value || (compactLayout && detailPaneVisible());
  const shouldShowSingleColumn = shouldUseSingleMailColumn.value;
  const willHideFolderList = shouldHideFolderList && !folderListHidden.value;

  if (shouldHideFolderList) {
    if (!folderListHidden.value) {
      responsiveFolderListHidden = true;
    }
    folderListHidden.value = true;
  } else if (responsiveFolderListHidden) {
    folderListHidden.value = false;
    responsiveFolderListHidden = false;
  }

  syncDisplayedMessageView({
    delayForFolderSlide: space.value === 'mail' && willHideFolderList && !shouldShowSingleColumn,
  });
}

function syncDisplayedMessageView({ delayForFolderSlide = false } = {}) {
  clearMessageViewTimer();
  if (!showMessageView.value) {
    displayedMessageView.value = false;
    return;
  }

  if (!delayForFolderSlide || messageViewMaximized.value) {
    displayedMessageView.value = true;
    return;
  }

  displayedMessageView.value = false;
  messageViewTimer = window.setTimeout(() => {
    messageViewTimer = null;
    if (showMessageView.value) {
      displayedMessageView.value = true;
    }
  }, Math.max(0, FOLDER_LIST_TRANSITION_MS - MESSAGE_VIEW_PRELOAD_MS));
}

function clearMessageViewTimer() {
  if (messageViewTimer == null) return;
  window.clearTimeout(messageViewTimer);
  messageViewTimer = null;
}

function availablePaneWidth() {
  const shellWidth = shellEl.value?.clientWidth || window.innerWidth || 0;
  const resizerCount = folderListHidden.value ? 0 : 1;
  return Math.max(0, shellWidth - SPACE_RAIL_WIDTH - resizerCount * RESIZER_WIDTH);
}

// Width the panes beside the sidebar need so it can never push them into
// horizontal overflow (R-10.1): the Contacts columns at their minimums, and in
// Mail every open message list column at its minimum (with the handles
// between them) plus the message view minimum. The columns area only scrolls
// once even that does not fit beside the folder list's own minimum.
function sidebarNeighbourReserve() {
  if (space.value === 'contacts') {
    return contactsDetailVisible.value
      ? DIRECTORY_COLUMN_MIN_WIDTHS.list + DIRECTORY_RESIZER_WIDTH + DIRECTORY_COLUMN_MIN_WIDTHS.detail
      : DIRECTORY_COLUMN_MIN_WIDTHS.list;
  }
  const columnCount = Math.max(1, columnsStore.columns.length);
  const columnsMinimum = columnCount * MESSAGE_COLUMN_MIN_WIDTH
    + (columnCount - 1) * MESSAGE_COLUMN_RESIZER_WIDTH;
  return displayedMessageView.value
    ? columnsMinimum + MESSAGE_COLUMN_RESIZER_WIDTH + MIN_COLUMN_WIDTHS.messageView
    : columnsMinimum;
}

function maxFolderListWidth() {
  return Math.min(
    MAX_COLUMN_WIDTHS.folderList,
    availablePaneWidth() - sidebarNeighbourReserve(),
  );
}

function clampColumnWidths() {
  if (!folderListHidden.value) {
    clampPane('folderList');
  }
}

function resolveTheme(value: Theme): 'dark' | 'light' {
  if (value !== 'system') return value;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

function applyTheme(value: Theme) {
  if (typeof document === 'undefined') return;
  const resolved = resolveTheme(value);
  appliedTheme.value = resolved;
  // services-ui drives theming off a `dark` class on <html>; we add an
  // explicit `light` class too so an explicit light choice can override
  // a dark system preference. Our own tokens key off the same classes.
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.classList.toggle('light', resolved === 'light');
  root.style.colorScheme = resolved;
}

// The stylesheets default to the classic palette; `palette-bolt` on <html>
// activates every Bolt override in assets/bolt-theme.css.
function applyPalette(value: Palette) {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('palette-bolt', value === 'bolt');
}

let systemThemeMedia: MediaQueryList | null = null;

function onSystemThemeChange() {
  if (theme.value === 'system') applyTheme('system');
}

function watchSystemTheme() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  systemThemeMedia = window.matchMedia('(prefers-color-scheme: light)');
  systemThemeMedia.addEventListener?.('change', onSystemThemeChange);
}

function unwatchSystemTheme() {
  systemThemeMedia?.removeEventListener?.('change', onSystemThemeChange);
  systemThemeMedia = null;
}
</script>

<template>
  <LoginGate v-if="showLogin">
    <AppButton v-if="offlineSignInRequested" @click="offlineSignInRequested = false">
      Back to downloaded mail
    </AppButton>
  </LoginGate>
  <div
    v-else
    ref="shellEl"
    class="shell"
    :class="{
      'shell--message-view-hidden': space === 'mail' && !displayedMessageView,
      'shell--message-list-hidden': space === 'mail' && !displayedMessageList,
      'shell--message-view-maximized': messageViewMaximized,
      'shell--folder-list-hidden': folderListHidden,
      'shell--contacts': space === 'contacts',
      'shell--attention': space === 'attention',
      'shell--column-resizing': activeResizePane !== null,
      'shell--spotlighting': activeSpotlight != null,
    }"
    :style="shellStyle"
  >
    <div
      v-if="(!isOnline || authStore.isOfflineSession) && !messageViewMaximized"
      class="shell__notice shell__offline"
    >
      <span role="status">{{ !isOnline ? 'Offline · Viewing downloaded mail' : reconnecting ? 'Reconnecting…' : 'Viewing downloaded mail' }}</span>
      <AppButton
        v-if="isOnline && authStore.isOfflineSession && !reconnecting"
        @click="restoreOfflineConnection"
      >
        Reconnect account
      </AppButton>
    </div>
    <PlannedMaintenanceNotice
      v-else-if="!messageViewMaximized && displayedMessageList"
      class="shell__notice"
      @dismiss="quickFilterInputEl?.focus()"
    />
    <header class="quick-filter" :inert="messageViewMaximized" :aria-hidden="messageViewMaximized">
      <div class="quick-filter__brand">
        <span class="quick-filter__glyph" aria-hidden="true" v-html="mailGlyph" />
        <span class="quick-filter__wordmark">Mail</span>
      </div>

      <div class="quick-filter__search" role="search">
        <input
          ref="quickFilterInputEl"
          class="quick-filter__input"
          :class="{ 'quick-filter__input--empty': quickFilterQuery.length === 0 }"
          type="search"
          :value="quickFilterQuery"
          :aria-label="quickFilterAriaLabel"
          :aria-keyshortcuts="quickFilterAriaShortcut"
          :placeholder="quickFilterPlaceholder"
          :title="space === 'contacts' ? undefined : 'Searches all folders in connected mail accounts'"
          autocomplete="off"
          spellcheck="false"
          :maxlength="space === 'contacts' ? undefined : MAIL_SEARCH_QUERY_LIMIT"
          @input="setQuickFilterQuery"
          @keydown.enter="imapMail?.submitSearch()"
          @keydown.esc="mailSearchActive && clearQuickFilterQuery()"
        />
        <kbd
          v-if="quickFilterQuery.length === 0"
          class="quick-filter__shortcut"
          aria-hidden="true"
        >{{ quickFilterShortcutLabel }}</kbd>
        <button
          v-if="quickFilterQuery.length > 0"
          class="quick-filter__clear"
          type="button"
          aria-label="Clear Quick Filter"
          title="Clear Quick Filter"
          @click="clearQuickFilterQuery"
        >
          <X :size="17" :stroke-width="2.25" aria-hidden="true" />
        </button>
      </div>

      <div class="quick-filter__actions">
        <a
          class="quick-filter__action"
          :href="BUG_REPORT_URL"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Report a bug"
          title="Report a bug"
        >
          <Bug :size="18" :stroke-width="1.75" aria-hidden="true" />
        </a>
        <a
          class="quick-filter__action"
          :href="FEEDBACK_URL"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Give feedback"
          title="Give feedback"
        >
          <Lightbulb :size="18" :stroke-width="1.75" aria-hidden="true" />
        </a>
        <button
          v-if="showThemeToggle"
          class="quick-filter__action theme-toggle"
          type="button"
          :aria-label="themeToggleLabel"
          :title="themeToggleLabel"
          @click="toggleTheme"
        >
          <Sun v-if="appliedTheme === 'dark'" :size="18" :stroke-width="1.75" aria-hidden="true" />
          <Moon v-else :size="18" :stroke-width="1.75" aria-hidden="true" />
        </button>
        <AppDrawer />
        <TopNavMenu
          class="quick-filter__menu"
          :theme="appliedTheme"
          :theme-toggle-label="themeToggleLabel"
          :show-theme-toggle="showThemeToggle"
          @toggle-theme="toggleTheme"
          @open-settings="showSettingsDialog = true"
        />
        <FeatureBeaconMenu @reveal="revealBeacon" />
        <AccountAvatarMenu
          @open-settings="showSettingsDialog = true"
          @show-mail-rules="showMailRules = true"
        />
      </div>
    </header>

    <AppSpaces
      :inert="messageViewMaximized"
      :aria-hidden="messageViewMaximized"
      :active="space"
      :unread-count="inboxUnread"
      :folder-list-hidden="folderListHidden"
      :sidebar-label="sidebarLabel"
      @change="requestSpaceChange"
      @toggle-folder-list="toggleFolderList"
      @open-settings="showSettingsDialog = true"
    />

    <div
      v-if="space !== 'attention'"
      class="sidebar-slot"
      :class="{ 'sidebar-slot--hidden': folderListHidden }"
      :aria-hidden="folderListHidden || messageViewMaximized"
      :inert="folderListHidden || messageViewMaximized"
    >
      <aside v-if="space === 'mail'" class="sidebar">
        <header class="sidebar__header">
          <AppButton class="sidebar__compose" :disabled="composeDisabled" @click="startCompose">
            <template #iconLeft>
              <Plus :size="16" :stroke-width="2" />
            </template>
            New Message
          </AppButton>
        </header>

        <FolderTree :external-folder-selected="imapFolderSelected" @pick-primary="imapMail?.clearFolder()">
          <template #unified-inbox><div ref="unifiedInboxNav" /></template>
          <template #primary-account><MailAccountLabel :address="accountLabel" /></template>
          <template #connected-accounts><div ref="imapFolderNav" /></template>
        </FolderTree>

        <footer class="sidebar__footer">
          <StorageUsageBar />
        </footer>
      </aside>
      <div
        v-else
        :id="CONTACTS_SIDEBAR_ID"
        class="sidebar sidebar--contacts"
      />
    </div>

    <div
      v-if="space !== 'attention'"
      class="column-resizer column-resizer--folder-list"
      :class="{
        'is-active': activeResizePane === 'folderList',
        'column-resizer--hidden': folderListHidden,
      }"
      role="separator"
      :aria-label="`Resize ${sidebarLabel}`"
      aria-orientation="vertical"
      :aria-valuemin="MIN_COLUMN_WIDTHS.folderList"
      :aria-valuemax="maxFolderListWidth()"
      :aria-valuenow="folderListWidth"
      :aria-hidden="folderListHidden || messageViewMaximized"
      :inert="messageViewMaximized"
      :tabindex="folderListHidden || messageViewMaximized ? -1 : 0"
      @pointerdown="startColumnResize('folderList', $event)"
      @keydown="onResizeHandleKeydown('folderList', $event)"
    />

    <template v-if="space === 'mail'">
      <ImapMail
        v-if="authStore.accountId != null && imapFolderNav"
        :key="authStore.accountId"
        ref="imapMail"
        :owner-id="authStore.accountId"
        :folder-target="imapFolderNav"
        :unified-target="unifiedInboxNav"
        :unread-count="inboxUnread"
        :search="quickFilterQuery"
        @folder-selected="selectImapFolder"
        @detail-visible="imapDetailVisible = $event"
        @maximized="messageViewMaximized = $event"
      />
      <MessageColumns
        v-if="displayedMessageList && !imapFolderSelected && !mailSearchActive"
        ref="messageColumns"
        :inert="messageViewMaximized"
        :aria-hidden="messageViewMaximized"
        :quick-filter-query="quickFilterQuery"
        :reading-pane-visible="displayedMessageView"
        :enable-threaded-view="Boolean(imapFolderNav)"
        :inline-reading="showInlineMessageView"
        @show-threads="imapMail?.openJmapFolder($event)"
      />
      <Teleport :to="inlineReaderTarget ?? undefined" :disabled="!inlineReaderTarget">
        <MessageView
          v-if="(displayedMessageView || showInlineMessageView) && !imapFolderSelected && !mailSearchActive"
          v-show="displayedMessageView || inlineReaderTarget != null"
          ref="nativeReader"
          :show-back="!showInlineMessageView"
          :maximized="messageViewMaximized"
          @back="closeInlineMessage"
          @toggle-maximized="messageViewMaximized = !messageViewMaximized"
        />
      </Teleport>
    </template>
    <ContactsView
      v-else-if="space === 'contacts'"
      ref="contactsViewEl"
      :filter-query="quickFilterQuery"
      :rail-target="`#${CONTACTS_SIDEBAR_ID}`"
      @detail-visible-change="contactsDetailVisible = $event"
    />

    <UnifiedAttention
      v-else-if="space === 'attention' && authStore.accountId != null"
      :key="authStore.accountId"
      :owner-id="authStore.accountId"
      :address="authStore.username || ''"
      :search="quickFilterQuery"
    />

    <!-- v-show keeps the button mounted, so closing the composer it opened can return focus to it. -->
    <ComposeFab
      v-if="space !== 'contacts'"
      v-show="showComposeFab"
      :disabled="composeDisabled"
      :above-dock="composeDocked"
      @click="startCompose"
    />
    <ComposeManager />
    <StoreErrorToast />
    <BulkOperationOverlay
      :active="mailStore.bulkOperation.active"
      item-label="messages"
      :label="mailStore.bulkOperation.label"
      singular-item-label="message"
      :total="mailStore.bulkOperation.total"
    />
    <MailRulesDialog v-if="showMailRules" @close="showMailRules = false" />
    <WelcomeModal
      v-if="showWelcomeModal"
      :active-spotlight="activeSpotlight"
      :progress="spotlightProgress"
      :reduced-motion="spotlightReducedMotion"
      :single-column="singleColumnLayout"
      @dismiss="dismissWelcomeModal"
      @spotlight="runSpotlight"
      @cancel-spotlight="cancelSpotlight"
    />
    <SpotlightOverlay
      :active="activeSpotlight != null"
      :targets="spotlightTargets"
      :stage="spotlightStage"
      :pointer="spotlightPointer"
      :dim="spotlightDim"
      :reduced-motion="spotlightReducedMotion"
    />
    <FeatureBeaconLayer v-if="showFeatureBeacons && beaconStore.enabled" />
    <SettingsDialog
      v-if="showSettingsDialog"
      :applied-theme="appliedTheme"
      @close="showSettingsDialog = false"
      @show-welcome="showWelcomeModalAgain"
    />
    <TagManagerDialog
      v-if="showTagManager"
      @close="showTagManager = false"
    />
  </div>
</template>

<style>
:root {
  --surface: var(--panel);
  --fg: var(--text);
  --spaces-bar-height: calc(56px + env(safe-area-inset-bottom));
  --border-soft: color-mix(in srgb, var(--border) 55%, transparent);
  --accent-bg: color-mix(in srgb, var(--accent) 22%, var(--panel2));
  --accent-fg: var(--accent);
  /* Chrome on the Bolt ramp (assets/styles.css). Dark: content on lower,
     folder list, popovers and dialogs on base, rail and top nav on raised.
     Light steps the other way (html.light below). */
  --space-rail-bg: var(--colour-neutral-raised);
  --space-rail-fg: var(--muted);
  --folder-list-bg: var(--colour-neutral-base);
  /* Top nav: same 56px band as before, sharing the rail's surface. The
     Bolt palette (assets/bolt-theme.css) re-points these tokens. */
  --top-nav-height: 56px;
  --top-nav-bg: var(--space-rail-bg);
  /* Modal look shared by every dialog (the Welcome modal defines it): a
     base-surface card with a border edge over a dark blurred scrim. */
  --modal-bg: var(--colour-neutral-base);
  --modal-surface: var(--modal-bg);
  --modal-border: var(--control-border);
  --modal-shadow:
    0 28px 80px color-mix(in srgb, #000 46%, transparent),
    inset 0 1px 0 color-mix(in srgb, #fff 8%, transparent);
  --modal-scrim: color-mix(in srgb, #000 64%, transparent);
  --modal-scrim-blur: blur(12px);
  --top-nav-wordmark: var(--accent);
  --top-nav-input-bg: var(--surface);
  --top-nav-popover-bg: var(--colour-neutral-base);
}

html.light,
.light {
  /* Content, dialogs and popovers on base, folder list on lower, rail and
     top nav on subtle. */
  --space-rail-bg: var(--colour-neutral-subtle);
  --folder-list-bg: var(--colour-neutral-lower);
  --top-nav-wordmark: var(--accent);
}

/* The columns area asks for the sum of its column widths; the grid gives
   it that much only while the reading pane keeps its minimum, and the
   area scrolls horizontally past that (the column handles live inside
   it, so no resizer track sits between the two). */
.shell {
  position: relative;
  --folder-resizer-width: var(--column-resizer-width, 6px);
  display: grid;
  grid-template-columns:
    56px
    auto
    var(--folder-resizer-width)
    minmax(var(--message-list-min-width, 280px), var(--message-columns-width, 360px))
    minmax(var(--message-view-min-width, 320px), 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  height: var(--app-viewport-height);
  background: var(--panel);
  color: var(--text);
  overflow: hidden;
}
.shell:has(> .shell__notice) {
  grid-template-rows: auto auto minmax(0, 1fr);
}
.shell--message-view-hidden {
  grid-template-columns:
    56px
    auto
    var(--folder-resizer-width)
    minmax(var(--message-list-min-width, 280px), 1fr)
    0px;
}
.shell--message-list-hidden {
  grid-template-columns:
    56px
    auto
    var(--folder-resizer-width)
    0px
    minmax(0, 1fr);
}
.shell--folder-list-hidden {
  --folder-resizer-width: 0px;
}
.shell--attention {
  grid-template-columns: 56px minmax(0, 1fr);
}
.shell > .unified-attention {
  grid-column: 2 / -1;
}
.shell--contacts {
  grid-template-columns:
    56px
    auto
    var(--folder-resizer-width)
    minmax(0, 1fr);
}
/* While a feature spotlight runs, the tour caption sits along the top edge
 * (FeatureCardGrid) and the composer sits directly beneath it. The dialog's
 * own backdrop is dropped so the scrim is the only dimming. The dock lifts
 * off the bottom edge so its ring is not clipped by the viewport. Three
 * classes outrank the components' scoped `[data-v]` rules. */
.shell.shell--spotlighting .compose-dialog {
  --spotlight-caption-space: 112px;
  align-items: start;
  padding-top: var(--spotlight-caption-space);
  box-sizing: border-box;
  background: transparent;
}
.shell.shell--spotlighting .compose-dialog__card {
  height: min(640px, calc(100vh - var(--spotlight-caption-space) - 24px));
}
.shell.shell--spotlighting .compose-dock {
  bottom: 14px;
}
.shell.shell--spotlighting .compose-dock__item {
  border-bottom: 2px solid var(--compose-dock-outline);
  border-radius: 10px;
}
/* The folder manager the tour opens sits above the scrim (120 > 90); its
 * own backdrop would dim the caption, so the scrim is the only dimming. */
body.spotlighting .folder-subs {
  background: transparent;
}
/* Grid items default to min-height: auto, which makes inner
 * overflow:auto containers grow to their content instead of scrolling.
 * Force every shell column to be allowed to shrink so its children can
 * own the vertical scroll. */
.shell > * { min-height: 0; min-width: 0; }
.shell > .msg-columns {
  grid-column: 4;
}
.shell > .message-view {
  grid-column: 5;
}
.shell--message-view-maximized > .message-view {
  position: fixed;
  inset: 0;
  z-index: 45;
  width: 100%;
  height: var(--app-viewport-height);
}
.shell--message-view-maximized > :is(
  .quick-filter,
  .app-spaces,
  .sidebar-slot,
  .column-resizer,
  .msg-columns
) {
  visibility: hidden;
}
.shell--message-list-hidden > .message-view {
  grid-column: 4 / -1;
}
.shell > .contacts { grid-column: 4 / -1; }

/* Trailing space in every scroller that can reach the compose button's
 * corner, so its last row or control scrolls clear of the button. A
 * pseudo-element, not padding: padding would shrink the size containers
 * that inline readers measure. */
.shell {
  --compose-fab-size: 56px;
}
.shell:not(.shell--contacts) :is(
  .msg-list__scroller,
  .attention-inbox__scroll,
  .conversation-reader:not(.conversation-reader--inline) > .conversation-reader__scroll,
  .message-view:not(.message-view--conversation, [data-inline-mail-reader] *) .message-view__body
)::after {
  content: "";
  display: block;
  height: calc(var(--compose-fab-size) + 24px);
}
/* The attachment bar stays put in that corner, so its actions end beside
 * the button. */
.shell:not(.shell--contacts) .message-view:not(.message-view--conversation, [data-inline-mail-reader] *) .message-attachment-bar {
  padding-right: calc(var(--compose-fab-size) + 24px);
}

.shell__notice {
  grid-column: 1 / -1;
  background: var(--top-nav-bg);
}
.shell__offline {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 4px 12px;
}

.quick-filter {
  grid-column: 1 / -1;
  position: relative;
  display: flex;
  align-items: center;
  column-gap: 16px;
  height: var(--top-nav-height);
  padding: 0 16px 0 14px;
  /* No bottom hairline: the bar reads as one surface with the sidebar. */
  background: var(--top-nav-bg);
}
.quick-filter__brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  flex-shrink: 0;
  user-select: none;
}
.quick-filter__glyph {
  display: inline-flex;
  width: 24px;
  height: 24px;
  color: var(--accent);
}
.quick-filter__glyph svg {
  display: block;
  width: 100%;
  height: 100%;
}
.quick-filter__wordmark {
  font-family: var(--font-display);
  font-size: 20px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.01em;
  color: var(--top-nav-wordmark);
}
/* Compact layouts only; see the 639px media query. */
.quick-filter__menu {
  display: none;
}
.quick-filter__actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.quick-filter__actions > .account-menu {
  margin-left: 2px;
}
.quick-filter__actions > .beacon-menu {
  margin: 0 4px;
}
.quick-filter__action,
.quick-filter__action.theme-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  text-decoration: none;
}
.quick-filter__action:hover,
.quick-filter__action:focus-visible,
.quick-filter__action.theme-toggle:hover,
.quick-filter__action.theme-toggle:focus-visible {
  background: var(--control-hover-bg);
  border-color: var(--control-hover-border);
}
.quick-filter__action:focus-visible,
.quick-filter__action.theme-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.quick-filter__search {
  position: relative;
  flex: 0 1 360px;
  min-width: 160px;
  margin: 0 auto;
}
.quick-filter__input {
  width: 100%;
  height: 36px;
  border: 1px solid var(--control-border);
  border-radius: 8px;
  background: var(--top-nav-input-bg);
  color: var(--text);
  font: inherit;
  font-size: 14px;
  padding: 0 40px 0 14px;
  outline: none;
}
.quick-filter__input--empty {
  padding-right: 70px;
}
/* .quick-filter__clear occupies the padding gutter, so the WebKit search
   affordances would sit beside it as a second clear button. */
.quick-filter__input::-webkit-search-cancel-button,
.quick-filter__input::-webkit-search-decoration {
  -webkit-appearance: none;
  appearance: none;
}
.quick-filter__input::placeholder {
  color: var(--muted);
}
.quick-filter__input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent);
}
.quick-filter__shortcut {
  position: absolute;
  top: 50%;
  right: 12px;
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: color-mix(in srgb, var(--surface) 88%, var(--rowHover));
  color: var(--muted);
  font-family: inherit;
  font-size: 11px;
  line-height: 1.2;
  pointer-events: none;
  transform: translateY(-50%);
}
.quick-filter__clear {
  position: absolute;
  top: 50%;
  right: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  line-height: 1;
  transform: translateY(-50%);
}
.quick-filter__clear svg {
  display: block;
}
.quick-filter__clear:hover,
.quick-filter__clear:focus-visible {
  background: var(--control-hover-bg);
  border-color: var(--control-hover-border);
  color: var(--text);
}
.quick-filter__clear:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

@media (max-width: 639px) {
  .shell {
    --folder-resizer-width: 0px;
  }
  /* Toasts span the phone's width, so they rise above the compose button. */
  .shell:not(.shell--contacts) {
    --toast-lift: calc(var(--compose-fab-size) + 16px);
  }
  .shell .sidebar-slot {
    position: absolute;
    /* Under `.compose-dialog` (50), which is a modal and has to be reachable
       from the one control that opens it here — the New Message button inside
       this drawer. At 70 the drawer covered the dialog it had just opened, and
       took its taps with it, which is what made compose unusable on a phone
       (CS-2.9). Nothing else occupies the band between the mail columns and
       the dialog, so this only reorders those two. */
    z-index: 40;
    top: var(--top-nav-height);
    bottom: 0;
    left: 56px;
    width: min(var(--folder-list-width, 240px), calc(100vw - 56px));
    max-width: calc(100vw - 56px);
    height: auto;
    transform: translateX(0);
    transition: transform var(--folder-list-transition-ms, 360ms) ease,
      box-shadow var(--folder-list-transition-ms, 360ms) ease;
    box-shadow: 18px 0 34px color-mix(in srgb, #000 28%, transparent);
  }
  .shell .sidebar-slot--hidden {
    width: min(var(--folder-list-width, 240px), calc(100vw - 56px));
    transform: translateX(-100%);
    box-shadow: none;
    pointer-events: none;
  }
  .shell .sidebar {
    width: 100%;
    transform: none;
  }
  .shell .column-resizer--folder-list {
    display: none;
  }
  .shell--message-view-hidden > .msg-columns,
  .shell--message-list-hidden > .message-view,
  .shell > .imap-mail {
    grid-column: 2 / -1;
  }
  /* Same 56px band: glyph, full-width filter, menu and avatar in one row.
     The wordmark and the desktop-only actions give the filter their room;
     the menu takes their place beside the avatar. */
  .quick-filter {
    column-gap: 8px;
    padding: 0 8px;
  }
  .quick-filter__wordmark {
    display: none;
  }
  .quick-filter__search {
    flex: 1 1 auto;
    min-width: 0;
    margin: 0;
  }
  .quick-filter__menu {
    display: block;
  }
  .quick-filter__actions > :not(.account-menu, .beacon-menu, .quick-filter__menu) {
    display: none;
  }
  .quick-filter__actions > .account-menu {
    margin-left: 0;
  }
}

@media (max-width: 639px) {
  .shell,
  .shell--message-view-hidden,
  .shell--message-list-hidden,
  .shell--attention {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr) var(--spaces-bar-height);
  }
  .quick-filter {
    grid-column: 1;
    grid-row: 1;
  }
  .shell > .app-spaces {
    grid-column: 1;
    grid-row: 3;
  }
  .shell .sidebar-slot {
    top: var(--top-nav-height);
    bottom: var(--spaces-bar-height);
    left: 0;
    width: min(var(--folder-list-width, 240px), 100vw);
    max-width: 100vw;
  }
  .shell .sidebar-slot--hidden {
    width: min(var(--folder-list-width, 240px), 100vw);
  }
  .shell > .msg-columns,
  .shell > .message-view,
  .shell > .contacts,
  .shell > .unified-attention,
  .shell > .imap-mail,
  .shell--message-view-hidden > .msg-columns,
  .shell--message-list-hidden > .message-view {
    grid-column: 1;
    grid-row: 2;
  }
  .shell:has(> .shell__notice) {
    grid-template-rows: auto auto minmax(0, 1fr) var(--spaces-bar-height);
  }
  .shell:has(> .shell__notice) > .quick-filter {
    grid-row: 2;
  }
  .shell:has(> .shell__notice) > .app-spaces {
    grid-row: 4;
  }
  .shell:has(> .shell__notice) > :is(.msg-columns, .message-view, .contacts, .unified-attention),
  .shell:has(> .shell__notice) > .imap-mail {
    grid-row: 3;
  }
  .shell:has(> .shell__notice) > .sidebar-slot {
    grid-row: 3 / 4;
    top: 0;
    bottom: 0;
  }
}

.sidebar-slot {
  width: var(--folder-list-width, 240px);
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  transition: width var(--folder-list-transition-ms, 360ms) ease;
}
.shell--column-resizing .sidebar-slot,
.shell--column-resizing .sidebar {
  transition: none;
}
.sidebar-slot--hidden {
  width: 0;
}
.sidebar {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  background: var(--folder-list-bg);
  width: var(--folder-list-width, 240px);
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  transform: translateX(0);
  transition: transform var(--folder-list-transition-ms, 360ms) ease;
}
.sidebar-slot--hidden .sidebar {
  transform: translateX(-100%);
}
.sidebar--contacts {
  grid-template-rows: minmax(0, 1fr);
}
.sidebar > * {
  min-width: 0;
}
.sidebar > nav { min-height: 0; overflow-y: auto; }
.sidebar__header {
  min-width: 0;
  padding: 12px 12px 10px;
}
/* New Message is our AppButton (services-ui PrimaryButton wrapper, which
   owns the 34px height and bold label). Here we only stretch it to the
   sidebar width; colour/hover stay owned by services-ui. */
.sidebar__compose {
  width: 100%;
  max-width: 100%;
}
.sidebar__footer {
  margin-top: auto;
  padding: 8px;
  border-top: 1px solid var(--border-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.column-resizer {
  position: relative;
  background: var(--folder-list-bg);
  cursor: col-resize;
  outline: none;
  touch-action: none;
}
.column-resizer--hidden {
  cursor: default;
  pointer-events: none;
}
.column-resizer::before {
  content: "";
  position: absolute;
  inset-block: 0;
  left: calc(50% - 0.5px);
  width: 1px;
  background: var(--border);
  transition: background-color 0.12s ease, box-shadow 0.12s ease;
}
.column-resizer:hover::before,
.column-resizer:focus-visible::before,
.column-resizer.is-active::before {
  background: var(--accent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 24%, transparent);
}
body.is-column-resizing {
  cursor: col-resize;
  user-select: none;
}
body.is-column-resizing iframe {
  pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
  .sidebar-slot,
  .sidebar {
    transition: none;
  }
}
</style>
