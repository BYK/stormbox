<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onUnmounted,
  ref,
  useId,
  watch,
} from 'vue';
import DOMPurify from 'dompurify';
import {
  ArrowLeft,
  ChevronDown,
  Clock,
  Mail,
  MailOpen,
  Moon,
  Printer,
  Star,
  Sun,
  Trash2,
} from '@lucide/vue';

import { useMessageAttachments } from '../composables/useMessageAttachments';
import { useMailNavigation } from '../composables/useMailNavigation';
import { useMessageTags } from '../composables/useMessageTags';
import { requestTagManager } from '../composables/useTagManagerRequest';
import { invokeThunderbirdShortcut } from '../composables/useThunderbirdShortcuts';
import { useAuthStore } from '../stores/auth-store';
import { useComposeStore } from '../stores/compose-store';
import { useMailStore } from '../stores/mail-store';
import { useSettingsStore } from '../stores/settings-store';
import type { Repository } from '../db/repository';
import type { ImapAttentionAction, RelayMessageBody } from '../sync/backends/imap/attention-relay';
import type { MessageBody, MessageRow } from '../types/db';
import type { MessageAddress } from '../utils/reply';
import {
  ALLOWED_URI_REGEXP,
  BODY_THEME_COLORS,
  BOLT_BODY_BACKGROUND,
  IFRAME_SANDBOX,
  buildInlineImageDataUrl,
  buildMessageSrcDoc,
  isInlineImageType,
  normalizeContentId,
  referencedInlineImageContentIds,
  sanitizeMessageDocument,
  sanitizeMessageHtml,
} from '../utils/message-html';
import { canDecodeRasterBlob, hasMatchingRasterSignature, MAX_RASTER_PREVIEW_BYTES } from '../utils/attachment-presentation';
import { bytesToBase64 } from '../utils/inline-images';
import { adaptHtmlForDarkMode } from '../utils/dark-email';
import { formatAddressList } from '../utils/address-parse';
import { closeContainingDropdown } from '../utils/dropdown';
import { fmtDate as readerDate } from '../utils/message-row-presentation';
import { resolveShortcut, titleWithShortcut, type ShortcutAction } from '../constants/shortcuts';
import { gmailLabelTags, imapTagPatch } from '../utils/imap-message-tags';
import { isComposingKeyEvent, isEditableTarget } from '../utils/keyboard';
import { plaintextToHtml } from '../utils/plaintext-html';
import { printMessage } from '../utils/message-print';
import { shortFrom } from '../utils/sender-avatar';
import { isScheduledMessage } from '../utils/scheduled-message';
import { baseThreadSubject } from '../utils/mail-threads';
import archiveIcon from '../assets/icons/tb-folder-archive.svg?raw';
import junkIcon from '../assets/icons/tb-folder-spam.svg?raw';
import forwardIcon from '../assets/icons/tb-forward.svg?raw';
import replyIcon from '../assets/icons/tb-reply.svg?raw';
import replyAllIcon from '../assets/icons/tb-reply-all.svg?raw';
import AppButton from './AppButton.vue';
import AppIconButton from './AppIconButton.vue';
import type { ConversationDisclosure } from './ConversationReader.vue';
import AttentionActionMenu from './AttentionActionMenu.vue';
import MaximizeButton from './MaximizeButton.vue';
import MessageAttachmentBar from './MessageAttachmentBar.vue';
import MessageAttachmentPreviews from './MessageAttachmentPreviews.vue';
import PdfViewerDialog from './PdfViewerDialog.vue';
import MessageReaderAvatar from './MessageReaderAvatar.vue';
import MessageTagChip from './MessageTagChip.vue';
import MessageTagStack from './MessageTagStack.vue';
import TagPickerPopover, { type PopoverAnchor } from './TagPickerPopover.vue';
import TlsReportPreview from './TlsReportPreview.vue';

// Minimum logical width we lay HTML email out at before scaling down.
// Reflowing typical marketing HTML below this gets visually messy
// (image-heavy headers collapse, multi-column tables stack awkwardly,
// inline buttons overlap). Below this shell width we therefore treat
// content as if it has at least this width and apply CSS zoom to fit,
// even when scrollWidth would technically not overflow.
const MIN_EMAIL_LAYOUT_WIDTH = 400;

const props = withDefaults(defineProps<{
  maximized?: boolean;
  showBack?: boolean;
  backLabel?: string;
  inConversation?: boolean;
  conversationSubject?: string;
  disclosure?: ConversationDisclosure;
  jmap?: { row: MessageRow; folderId: number; body: MessageBody | null; addresses: MessageAddress[]; error?: string };
  imap?: {
    id: string;
    subject: string;
    from_text: string;
    to_text: string;
    ccText: string;
    received_at: number;
    keywords_json: string;
    labels: string[];
    knownLabels: string[];
    gmailLabels: boolean;
    canSend: boolean;
    seen: boolean;
    flagged: boolean;
    disabled: boolean;
    canArchive?: boolean;
    canJunk?: boolean;
    canTrash?: boolean;
    body?: RelayMessageBody;
    downloadAttachment?: (part: string, options: Parameters<Repository['downloadImapAttachment']>[3]) => Promise<Blob>;
    bodyError?: string;
    retrying?: boolean;
    preview?: string | null;
    actionError?: string;
  };
}>(), { maximized: false, showBack: true });
const emit = defineEmits<{
  toggleMaximized: [];
  back: [];
  imapAction: [action: ImapAttentionAction];
  imapCompose: [kind: 'reply' | 'reply-all' | 'forward', inlineTarget?: HTMLElement];
}>();
const messageViewEl = ref<HTMLElement | null>(null);
const bodyScrollEl = ref<HTMLElement | null>(null);
const inlineToolbarTarget = ref<HTMLElement | null>(null);
watch(() => props.maximized, async (maximized) => {
  if (!maximized || props.inConversation) return;
  await nextTick();
  if (!messageViewEl.value?.contains(document.activeElement)) {
    messageViewEl.value?.focus({ preventScroll: true });
  }
});

let sizeChange = 0;
let fitIframe: (() => void) | null = null;
async function toggleMaximized() {
  const restoringConversation = props.inConversation && props.maximized;
  const messageId = viewMessageId.value;
  const bodyEl = bodyScrollEl.value;
  const scrollRange = bodyEl ? bodyEl.scrollHeight - bodyEl.clientHeight : 0;
  const progress = scrollRange > 0 && bodyEl ? bodyEl.scrollTop / scrollRange : 0;
  const frame = iframeRef.value as HTMLIFrameElement | null;
  const frameDoc = frame?.contentDocument;
  const bodyTop = bodyEl?.getBoundingClientRect().top ?? 0;
  const frameTop = frame?.getBoundingClientRect().top ?? 0;
  const bodyBottom = bodyEl?.getBoundingClientRect().bottom ?? 0;
  const anchor = [...(frameDoc?.body.querySelectorAll('*') ?? [])].find((element) => {
    if (element.childElementCount) return false;
    const rect = element.getBoundingClientRect();
    return rect.height > 0 && rect.bottom + frameTop > bodyTop && rect.top + frameTop < bodyBottom;
  });
  const anchorOffset = anchor ? frameTop + anchor.getBoundingClientRect().top - bodyTop : 0;
  const change = ++sizeChange;
  emit('toggleMaximized');
  await nextTick();
  if (props.inConversation && props.maximized && !messageViewEl.value?.contains(document.activeElement)) {
    messageViewEl.value?.focus({ preventScroll: true });
  }
  fitIframe?.();
  await nextTick();
  if (restoringConversation && change === sizeChange && !props.maximized
    && !messageViewEl.value?.contains(document.activeElement)) {
    (tagMenuTrigger.value ?? messageViewEl.value)?.focus({ preventScroll: true });
  }
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
    if (change === sizeChange && messageId === viewMessageId.value && bodyEl?.isConnected) {
      if (anchor?.isConnected && frame?.isConnected) {
        bodyEl.scrollTop += frame.getBoundingClientRect().top + anchor.getBoundingClientRect().top
          - bodyEl.getBoundingClientRect().top - anchorOffset;
      } else {
        bodyEl.scrollTop = progress * (bodyEl.scrollHeight - bodyEl.clientHeight);
      }
    }
  }));
}

const mailStore = useMailStore();
const navigation = useMailNavigation();
const authStore = useAuthStore();
const composeStore = useComposeStore();
const settingsStore = useSettingsStore();
const shortcutScheme = computed(() => settingsStore.get('shortcutScheme'));
const hasReaderShortcuts = computed(() => !props.showBack || props.backLabel != null || props.imap != null || props.inConversation);
/** Toolbar title with the key the active scheme binds, e.g. `Reply (R)`. */
function actionTitle(label: string, action: ShortcutAction): string {
  return props.maximized && !hasReaderShortcuts.value ? label : titleWithShortcut(label, action, shortcutScheme.value);
}

function onReadingKeyDown(event: KeyboardEvent) {
  const inlineComposer = composeStore.activeSession?.inlineTarget;
  if (event.defaultPrevented || isComposingKeyEvent(event) || isEditableTarget(event.target)
    || (composeStore.isExpanded && (!inlineComposer || inlineComposer.contains(document.activeElement)))
    || tagMenuAnchor.value
    || (event.target instanceof Element && event.target.closest('details[open]'))
    || messageViewEl.value?.querySelector('[role="dialog"], details[open]')) return;
  if (props.maximized && event.key === 'Escape') {
    event.preventDefault();
    void toggleMaximized();
    return;
  }
  // Inline and account-specific readers handle shortcuts in their own view.
  if (!hasReaderShortcuts.value || !viewMessage.value || isPendingScheduled.value) return;
  const action = resolveShortcut(event, shortcutScheme.value)?.action;
  const handler = readerShortcut(action);
  if (!handler) return;
  event.preventDefault();
  void handler();
}

const htmlShellRef = ref(null);
const iframeRef = ref(null);
const iframeSrcDoc = ref('');
const iframeHeight = ref(120);
const resolvedCidPartIds = ref<ReadonlySet<string>>(new Set());
const cidResolutionSettled = ref(false);
const effectiveColorScheme = ref(getEffectiveColorScheme());
// Allow the user to disable dark mode in the message view only,
// independently of the global theme toggle. Resets when the open message
// changes so it's not a sticky preference.
const forceLightBody = ref(false);

// App theme, unless this one message has been escaped to light.
const bodyColorScheme = computed(() =>
  (effectiveColorScheme.value === 'dark' && forceLightBody.value)
    ? 'light'
    : effectiveColorScheme.value);
const iframeBackground = computed(() => {
  const scheme = bodyColorScheme.value === 'dark' ? 'dark' : 'light';
  return settingsStore.get('palette') === 'bolt'
    ? BOLT_BODY_BACKGROUND[scheme]
    : BODY_THEME_COLORS[scheme].background;
});

const isImap = computed(() => props.imap != null);
const imapBody = computed(() => props.imap?.body);
const body = computed(() => {
  if (!isImap.value) return props.jmap ? props.jmap.body : mailStore.messageBody;
  const source = imapBody.value;
  return source ? { text: source.text, html: source.html ?? '', attachments: source.attachments ?? [] } : null;
});
// null while the body is still loading; a (possibly empty) object once the
// load completes. Used to show the loading placeholder only while loading,
// not for a message that has genuinely no body content.
const bodyLoaded = computed(() => body.value != null);
const canPrint = computed(() => bodyLoaded.value && (!body.value?.html || cidResolutionSettled.value));
let sanitizedBodyHtml = '';
let closePrintFrame: (() => void) | undefined;

// Render plaintext bodies the way Thunderbird Desktop does: keep the
// original line breaks/whitespace (white-space: pre-wrap), linkify URLs
// and addresses, and tag quoted lines. The converter only emits escaped
// text plus our own anchor/span tags, but we still sanitize for defence
// in depth (and to keep target/rel on the generated links).
const textHtml = computed(() => {
  const raw = body.value?.text;
  if (!raw) return '';
  return DOMPurify.sanitize(plaintextToHtml(raw), {
    ALLOWED_URI_REGEXP,
    ADD_ATTR: ['target'],
  });
});
// The open message is resolved by the store from the folder it was
// opened in, so a message read from any list column shows here.
const message = computed(() => props.imap ? null : props.jmap?.row ?? mailStore.openMessage ?? null);
const viewMessage = computed(() => props.imap ?? message.value);
const selectedMessageId = computed(() => props.imap ? null : props.jmap?.row.id ?? mailStore.selectedMessageId);
const viewMessageId = computed(() => props.imap?.id ?? selectedMessageId.value);
const headerExpanded = ref(false);
const metadataId = useId();
const senderText = computed(() => shortFrom(viewMessage.value?.from_text) || '(no sender)');
const recipientText = computed(() => viewMessage.value?.to_text ? `To ${viewMessage.value.to_text}` : 'Message details');
const detailsLabel = computed(() => `${headerExpanded.value ? 'Hide' : 'Show'} message details${viewMessage.value?.to_text ? `: ${recipientText.value}` : ''}`);
const displayedDate = computed(() => hasScheduledBanner.value
  ? message.value?.sent_at ?? viewMessage.value?.received_at : viewMessage.value?.received_at);
watch(viewMessageId, () => {
  headerExpanded.value = false;
  if (bodyScrollEl.value) bodyScrollEl.value.scrollTop = 0;
});
/** Folder the open message was opened from; folder-specific actions act on it. */
const messageSource = computed(() => ({ sourceFolderId: props.jmap?.folderId ?? mailStore.openMessageFolderId }));
const messageFolder = computed(() => props.jmap ? mailStore.folderById(props.jmap.folderId) : mailStore.openMessageFolder);
const messageAccountId = computed(() => message.value?.account_id ?? null);

// Tags on the open message (MK-6.5): the tag stack in the toolbar opens
// the tag menu, and the header lists the tags as removable chips. The
// single-column layout has no row hover, so this is where a phone user
// tags a single message.
const { definitions: tagDefinitions, tagsFor } = useMessageTags();
const gmailTags = computed(() => props.imap?.gmailLabels
  ? gmailLabelTags(props.imap.labels, tagDefinitions.value, props.imap.knownLabels)
  : []);
const keywordTags = computed(() => tagsFor(viewMessage.value));
const messageTags = computed(() => [
  ...keywordTags.value,
  ...gmailTags.value.filter((tag) => tag.applied),
]);
const seen = computed(() => props.imap?.seen ?? Number(message.value?.is_seen) === 1);
const flagged = computed(() => props.imap?.flagged ?? Number(message.value?.is_flagged) === 1);
const seenLabel = computed(() => seen.value ? 'Mark as unread' : 'Mark as read');
const starLabel = computed(() => flagged.value ? 'Unstar' : 'Star');
const messageTagTargets = computed(() => (viewMessage.value ? [viewMessage.value] : []));
const canTagMessage = computed(() => !!props.imap || (message.value != null && !isScheduledMessage(message.value)));
const pickerDefinitions = computed(() => props.imap?.gmailLabels
  ? tagDefinitions.value.filter((definition) => keywordTags.value.some(({ keyword }) => keyword === definition.keyword))
  : tagDefinitions.value);
const actionsDisabled = computed(() => props.imap?.disabled ?? false);
const canRespond = computed(() => !props.imap || (props.imap.canSend && bodyLoaded.value));
const canDelete = computed(() => props.imap?.canTrash !== false);

// The toolbar's tag stack opens the menu as a popover: the header sits in
// an overflow-hidden article, which would clip an inline dropdown.
const tagMenuButton = ref<InstanceType<typeof AppIconButton> | null>(null);
const overflowMenu = ref<InstanceType<typeof AttentionActionMenu> | null>(null);
const tagMenuTrigger = ref<HTMLElement | null>(null);
function overflowTrigger() {
  return overflowMenu.value?.$el.querySelector('summary') as HTMLElement | null;
}
const tagMenuAnchor = ref<PopoverAnchor | null>(null);
const tagStackLabel = computed(() => (
  messageTags.value.length === 0 ? 'Tag' : `Tags: ${messageTags.value.map((tag) => tag.name).join(', ')}`
));
function toggleTagMenu(origin?: HTMLElement | null) {
  if (tagMenuAnchor.value) {
    tagMenuAnchor.value = null;
    return;
  }
  const primary = tagMenuButton.value?.$el as HTMLElement | undefined;
  tagMenuTrigger.value = origin ?? (primary && getComputedStyle(primary).display !== 'none' ? primary : overflowTrigger());
  const rect = tagMenuTrigger.value?.getBoundingClientRect();
  if (!rect) return;
  tagMenuAnchor.value = {
    top: rect.top, left: rect.left, width: rect.width, height: rect.height,
  };
}
function closeTagMenu() {
  tagMenuAnchor.value = null;
}
// A different message (or none) closes the menu with the row it was for.
watch(viewMessageId, closeTagMenu);

async function setMessageTag(keyword: string, on: boolean) {
  if (props.imap) {
    if (props.imap.disabled) return;
    emit('imapAction', { type: 'tags', tags: imapTagPatch(keyword, on, gmailTags.value) });
    return;
  }
  if (!message.value) return;
  await mailStore.setTagsMany(
    [message.value.id],
    on ? { add: [keyword] } : { remove: [keyword] },
    messageSource.value,
  );
}

async function clearMessageTags() {
  if (props.imap) {
    if (props.imap.disabled) return;
    emit('imapAction', { type: 'tags', tags: { remove: keywordTags.value.map(({ keyword }) => keyword), removeLabels: props.imap.labels } });
    return;
  }
  if (!message.value) return;
  await mailStore.clearTagsMany([message.value.id], { ...messageSource.value, rows: [message.value] });
}

function manageTags() {
  closeTagMenu();
  requestTagManager();
}

const attachmentParts = computed(() => (
  Array.isArray(body.value?.attachments) ? body.value.attachments : []
));
const {
  rows: attachmentRows,
  openedPdf,
  closePdf,
  preview: previewAttachment,
  download: downloadAttachment,
  retry: retryAttachment,
} = useMessageAttachments({
  messageId: viewMessageId,
  accountId: messageAccountId,
  attachments: attachmentParts,
  resolvedCidPartIds,
  cidResolutionSettled,
  imapDownload: computed(() => props.imap?.downloadAttachment),
});

/**
 * The message's Cc and Bcc recipients, so the audience is visible before
 * replying (CS-2.7). There is no `cc_text` column, and there should not be:
 * the addresses are already cached one per row, which is the form Reply All
 * needs anyway. Bcc is only ever present on the user's own copy (drafts,
 * scheduled, Sent); the server strips the header before delivery (RFC 8621
 * §7.5), so a received message has none to show.
 */
function addressText(kind: 'cc' | 'bcc') {
  return formatAddressList(
    (props.jmap?.addresses ?? mailStore.selectedMessageAddresses)
      .filter((row) => row.kind === kind && row.email)
      .sort((a, b) => a.position - b.position)
      .map((row) => ({ ...(row.name ? { name: row.name } : {}), email: row.email })),
  );
}
const ccText = computed(() => props.imap?.ccText ?? addressText('cc'));
const bccText = computed(() => props.imap ? '' : addressText('bcc'));

let resizeObserver = null;
let iframeMeasurementCleanup = null;
let themeMediaQuery = null;
let themeMutationObserver = null;
// Monotonic guard so an async inline-image render can detect that a newer
// body/scheme render has superseded it.
let renderToken = 0;

function applyHtmlSrcDoc(html, colorScheme) {
  const nextSrcDoc = buildMessageSrcDoc(html, { colorScheme });
  // Only reset the height when the srcdoc actually changes. The
  // mail-store fires `refreshMessageBody` twice per `selectMessage`
  // call (once immediately, once after the body-prefetch queue
  // resolves) — both runs assign a fresh body object with the same
  // content. Vue's reactive setter sees a new object reference and
  // re-runs this watch, but the computed srcdoc string is identical.
  // Setting `srcdoc` to the same string is a no-op in the DOM (the
  // iframe doesn't reload, so `load` never refires), and an
  // unconditional `iframeHeight = 120` reset would clobber the height
  // measure() already set — leaving the iframe stuck at 120 px on
  // every fresh open.
  if (nextSrcDoc === iframeSrcDoc.value) return;
  teardownResizeObserver();
  iframeSrcDoc.value = nextSrcDoc;
  iframeHeight.value = 120;
  nextTick(() => {
    if (iframeSrcDoc.value === nextSrcDoc) {
      iframeHeight.value = Math.max(iframeHeight.value, 120);
    }
  });
}

// Resolve inline `cid:` image references to data: URLs. We only fetch
// parts that (a) belong to this message, (b) are an allowed raster image
// type, and (c) are actually referenced by the body. Any other cid is
// left untouched — it renders broken and never triggers a request.
function resolveCidImageUrls(next, signal?: AbortSignal) {
  const urls = new Map<string, string>();
  const partIds = new Set<string>();
  const html = next?.html;
  const parts = next?.attachments;
  if (!html || !Array.isArray(parts)) return { urls, partIds };
  const referenced = referencedInlineImageContentIds(html);
  const candidates = parts.filter((part) => {
    const cid = normalizeContentId(part?.cid);
    const blobId = part?.blob_id;
    return !!cid
      && !!blobId
      && isInlineImageType(part?.mime_type)
      && (!props.imap || part?.size == null || part.size <= MAX_RASTER_PREVIEW_BYTES)
      && referenced.has(cid);
  });
  if (candidates.length === 0) return { urls, partIds };

  const accountId = message.value?.account_id ?? null;
  const imapDownload = props.imap?.downloadAttachment;
  return (async () => {
    for (const part of candidates) {
      if (signal?.aborted) break;
      const cid = normalizeContentId(part.cid);
      const url = imapDownload
        ? await imapDownload(part.blob_id, { type: part.mime_type, inlineImage: true, signal }).then(async (blob) => {
          if (!await hasMatchingRasterSignature(blob, part.mime_type) || !await canDecodeRasterBlob(blob)) return null;
          return buildInlineImageDataUrl(bytesToBase64(new Uint8Array(await blob.arrayBuffer())), part.mime_type);
        }).catch(() => null)
        : await mailStore.loadInlineImageUrl(part.blob_id, part.mime_type, part.name, accountId);
      if (url) {
        urls.set(cid, url);
        partIds.add(part.part_id);
      }
    }
    return { urls, partIds };
  })();
}

async function renderHtmlBody(next, colorScheme, signal: AbortSignal) {
  const myToken = (renderToken += 1);
  resolvedCidPartIds.value = new Set();
  cidResolutionSettled.value = false;
  if (!next?.html) {
    teardownResizeObserver();
    iframeSrcDoc.value = '';
    iframeHeight.value = 120;
    cidResolutionSettled.value = true;
    return;
  }
  // Guard against a newer body/scheme starting to render while we await
  // inline-image blob downloads, so a fast selection change can't paint
  // a stale message.
  const resolution = resolveCidImageUrls(next, signal);
  if (props.imap && resolution instanceof Promise) {
    const html = sanitizeMessageDocument(next.html);
    applyHtmlSrcDoc(colorScheme === 'dark' ? adaptHtmlForDarkMode(html) : html, colorScheme);
  }
  const { urls: cidUrls, partIds } = resolution instanceof Promise
    ? await resolution
    : resolution;
  if (myToken !== renderToken || signal.aborted) return;
  // Adapt for dark before building the srcdoc, so the first paint is already
  // dark-correct and never flashes the un-themed email (see dark-email.ts).
  const safeHtml = sanitizeMessageDocument(next.html, cidUrls);
  const themedHtml = colorScheme === 'dark' ? adaptHtmlForDarkMode(safeHtml) : safeHtml;
  sanitizedBodyHtml = safeHtml;
  resolvedCidPartIds.value = partIds;
  cidResolutionSettled.value = true;
  applyHtmlSrcDoc(themedHtml, colorScheme);
}

watch([body, bodyColorScheme], ([next, colorScheme], _previous, onCleanup) => {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  void renderHtmlBody(next, colorScheme, controller.signal);
}, { immediate: true });

watch(viewMessageId, () => {
  forceLightBody.value = false;
});

let openingDraftId: number | null = null;
watch([message, body], ([selected, selectedBody]) => {
  if (props.inConversation || !selected || Number(selected.is_draft) !== 1 || !selectedBody) return;
  if (openingDraftId === selected.id) return;
  openingDraftId = selected.id;
  void composeStore.prepareDraftFromMessage(selected, selectedBody).then((sessionId) => {
    if (sessionId && mailStore.selectedMessageId === selected.id) {
      mailStore.selectMessage(null);
      mailStore.clearSelection();
    }
  }).finally(() => {
    if (openingDraftId === selected.id) openingDraftId = null;
  });
}, { immediate: true });

// Only offered in dark mode for HTML bodies; plain text already follows the
// readable app theme.
const canForceLightBody = computed(() =>
  effectiveColorScheme.value === 'dark' && !!iframeSrcDoc.value);

function toggleBodyLightMode() {
  forceLightBody.value = !forceLightBody.value;
}

function getEffectiveColorScheme() {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (root.classList.contains('dark')) return 'dark';
    if (root.classList.contains('light')) return 'light';
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  // The app's CSS defaults to dark unless a light preference/theme wins.
  return 'dark';
}

function updateEffectiveColorScheme() {
  effectiveColorScheme.value = getEffectiveColorScheme();
}

function teardownResizeObserver() {
  fitIframe = null;
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  iframeMeasurementCleanup?.();
  iframeMeasurementCleanup = null;
}

function teardownThemeObservers() {
  if (themeMediaQuery) {
    if (typeof themeMediaQuery.removeEventListener === 'function') {
      themeMediaQuery.removeEventListener('change', updateEffectiveColorScheme);
    } else if (typeof themeMediaQuery.removeListener === 'function') {
      themeMediaQuery.removeListener(updateEffectiveColorScheme);
    }
    themeMediaQuery = null;
  }

  if (themeMutationObserver) {
    themeMutationObserver.disconnect();
    themeMutationObserver = null;
  }
}

function initialIframeHeight() {
  return 120;
}

onMounted(() => {
  updateEffectiveColorScheme();

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    themeMediaQuery = window.matchMedia('(prefers-color-scheme: light)');
    if (typeof themeMediaQuery.addEventListener === 'function') {
      themeMediaQuery.addEventListener('change', updateEffectiveColorScheme);
    } else if (typeof themeMediaQuery.addListener === 'function') {
      themeMediaQuery.addListener(updateEffectiveColorScheme);
    }
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    themeMutationObserver = new MutationObserver(updateEffectiveColorScheme);
    themeMutationObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }
});

onUnmounted(() => {
  closePrintFrame?.();
  renderToken += 1;
  teardownResizeObserver();
  teardownThemeObservers();
  iframeSrcDoc.value = '';
});

function onIframeLoad() {
  teardownResizeObserver();
  const iframe = iframeRef.value;
  if (!iframe) return;
  const doc = iframe.contentDocument;
  if (!doc?.body) return;

  // Open links in a new tab. Without allow-scripts the iframe cannot
  // do navigation on its own anyway, but anchor clicks still bubble
  // up to the parent's default handling — which would replace the
  // whole webmail tab. target=_blank + rel=noopener fixes that.
  doc.querySelectorAll('a[href]').forEach((a) => {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  });

  const onIframeKeyDown = (event: KeyboardEvent) => {
    onReadingKeyDown(event);
    if (!props.imap && !props.inConversation) invokeThunderbirdShortcut(event);
  };
  doc.addEventListener('keydown', onIframeKeyDown, true);

  let active = true;
  let rafScheduled = false;
  const docEl = doc.documentElement;
  const bodyEl = doc.body;

  // Apply a fit ratio against the *current* iframe viewport. We
  // deliberately re-measure on every call (and never observe the
  // iframe document directly): caching a "natural" width from one
  // viewport size and re-using it at another viewport produced
  // unpredictable zoom values for responsive content, because text
  // and other reflowable elements report scrollWidth == viewport at
  // the moment of measurement rather than their true min-content
  // width.
  //
  // Clearing `zoom` before measuring ensures scrollWidth reflects the
  // content's preferred width at the current viewport, independent of
  // any prior fit we applied. The browser only commits one frame per
  // animation tick, so the transient zoom=1 reset is not visible.
  //
  // The approach is the CSS `zoom` model used by Gmail's mobile web
  // viewer, not `transform: scale` from the host — `zoom` participates
  // in layout, so the iframe document's scaled metrics stay consistent
  // and a ResizeObserver scoped to the host shell does not feed back
  // on its own writes.
  const applyFit = () => {
    if (!active) return;
    const shellEl = htmlShellRef.value;
    const shellWidth = shellEl?.clientWidth ?? 0;
    if (shellWidth <= 0) return;
    docEl.style.zoom = '';
    const contentWidth = Math.max(
      docEl.scrollWidth,
      bodyEl.scrollWidth,
      1,
    );
    const bodyStyle = doc.defaultView?.getComputedStyle(bodyEl);
    const rootStyle = doc.defaultView?.getComputedStyle(docEl);
    const bottomSpace = [
      bodyStyle?.marginBottom,
      rootStyle?.paddingBottom,
      rootStyle?.borderBottomWidth,
      rootStyle?.marginBottom,
    ].reduce((total, value) => total + Math.max(0, Number.parseFloat(value ?? '') || 0), 0);
    const bodyTop = Math.max(0, bodyEl.getBoundingClientRect().top + (doc.defaultView?.scrollY ?? 0));
    const contentHeight = Math.max(
      bodyTop + Math.max(bodyEl.offsetHeight, bodyEl.scrollHeight) + bottomSpace,
      initialIframeHeight(),
    );
    // Clamp the effective content width: even if the document reflowed
    // to fit a very narrow viewport, fall back to MIN_EMAIL_LAYOUT_WIDTH
    // so the email still renders at a sensible layout size and zooms
    // down rather than reflowing into something cramped.
    const effectiveWidth = Math.max(contentWidth, MIN_EMAIL_LAYOUT_WIDTH);
    const ratio = effectiveWidth > shellWidth ? shellWidth / effectiveWidth : 1;
    docEl.style.zoom = ratio === 1 ? '' : String(ratio);
    const nextHeight = Math.max(120, Math.ceil(contentHeight * ratio));
    if (nextHeight !== iframeHeight.value) {
      iframeHeight.value = nextHeight;
    }
  };
  fitIframe = applyFit;

  // MDN guidance for ResizeObserver feedback safety: defer the
  // callback to a rAF and skip re-entrant scheduling.
  const scheduleApplyFit = () => {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      applyFit();
    });
  };

  applyFit();

  const cleanups: Array<() => void> = [];
  const scheduleApplyFitAfter = (delay: number | 'raf') => {
    if (delay === 'raf') {
      if (typeof requestAnimationFrame !== 'function') return;
      const id = requestAnimationFrame(applyFit);
      cleanups.push(() => cancelAnimationFrame(id));
      return;
    }
    const id = window.setTimeout(applyFit, delay);
    cleanups.push(() => clearTimeout(id));
  };

  // Late-arriving inline content (fonts, images, slow stylesheets) may
  // grow the iframe document after the initial measurement. Re-apply a
  // few times so the height and zoom settle correctly.
  scheduleApplyFitAfter('raf');
  scheduleApplyFitAfter(150);
  scheduleApplyFitAfter(600);

  for (const img of Array.from(doc.images ?? []) as HTMLImageElement[]) {
    if (img.complete) continue;
    img.addEventListener('load', applyFit, { once: true });
    img.addEventListener('error', applyFit, { once: true });
    cleanups.push(() => {
      img.removeEventListener('load', applyFit);
      img.removeEventListener('error', applyFit);
    });
  }

  if (doc.fonts?.ready) {
    doc.fonts.ready.then(applyFit).catch(() => {});
  }

  iframeMeasurementCleanup = () => {
    active = false;
    doc.removeEventListener('keydown', onIframeKeyDown, true);
    for (const cleanup of cleanups) cleanup();
  };

  if (typeof ResizeObserver === 'function' && htmlShellRef.value) {
    resizeObserver = new ResizeObserver(scheduleApplyFit);
    resizeObserver.observe(htmlShellRef.value);
  }
}

function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  return Number.isNaN(d.valueOf()) ? '' : d.toLocaleString();
}

function printOpenMessage() {
  const selected = viewMessage.value;
  const loaded = body.value;
  if (!selected || !loaded || !canPrint.value) return;
  closePrintFrame?.();
  closePrintFrame = printMessage({
    subject: selected.subject || '(no subject)',
    headers: [
      ['From', selected.from_text || '(no sender)'],
      ['To', selected.to_text || ''],
      ['Cc', ccText.value],
      ['Bcc', bccText.value],
      [hasScheduledBanner.value ? 'Send at' : 'Date', fmtDate(hasScheduledBanner.value
        ? message.value?.sent_at ?? selected.received_at : selected.received_at)],
      ['Attachments', attachmentRows.value.map(({ part }) => part.name || 'Unnamed attachment').join(', ')],
    ],
    sanitizedHtml: loaded.html ? sanitizedBodyHtml : '',
    text: loaded.text ?? '',
  });
}

// The stored body HTML references inline images by cid:, which only
// resolve within the original message. For reply/forward, inline those
// images as data: URLs in the quote so the compose send pipeline
// re-uploads them as fresh cid attachments on the new message; otherwise
// the quoted image is a dangling cid: reference.
function quoteBody() {
  const b = body.value;
  if (!b?.html) return b ?? {};
  const resolution = resolveCidImageUrls(b);
  if (!(resolution instanceof Promise)) return b;
  return resolution.then(({ urls }) => urls.size ? { ...b, html: sanitizeMessageHtml(b.html, urls) } : b);
}

async function reply() {
  if (props.imap) return emit('imapCompose', 'reply');
  if (!message.value) return;
  await composeStore.prepareReplyFromMessage(message.value, quoteBody());
}

async function replyAll() {
  if (props.imap) return emit('imapCompose', 'reply-all');
  if (!message.value) return;
  await composeStore.prepareReplyAll(message.value, quoteBody());
}

const inlineReplyTarget = ref<HTMLElement | null>(null);
const quickReplyTrigger = ref<HTMLElement | null>(null);
const inlineReplyOpen = computed(() => {
  const target = inlineReplyTarget.value;
  return target !== null && composeStore.activeSession?.inlineTarget === target;
});
watch(inlineReplyTarget, (target, previous) => {
  if (previous && previous !== target) composeStore.detachInlineReply(previous);
});
watch(inlineReplyOpen, async (open) => {
  if (open || !inlineReplyTarget.value?.contains(document.activeElement)) return;
  await nextTick();
  if (!composeStore.isExpanded) quickReplyTrigger.value?.focus({ preventScroll: true });
}, { flush: 'sync' });
onBeforeUnmount(() => {
  if (inlineReplyTarget.value) composeStore.detachInlineReply(inlineReplyTarget.value);
});

async function quickReply(kind: 'reply' | 'reply-all', event: MouseEvent) {
  const target = inlineReplyTarget.value;
  if (!target?.isConnected || inlineReplyOpen.value) return;
  quickReplyTrigger.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  if (props.imap) return emit('imapCompose', kind, target);
  const row = message.value;
  if (!row) return;
  const quote = quoteBody();
  if (kind === 'reply') await composeStore.prepareReplyFromMessage(row, quote, target);
  else await composeStore.prepareReplyAll(row, quote, target);
}

async function forward() {
  if (props.imap) return emit('imapCompose', 'forward');
  if (!message.value) return;
  await composeStore.prepareForward(message.value, quoteBody());
}

async function archive() {
  if (props.imap) return emit('imapAction', { type: 'archive' });
  if (!message.value) return;
  try {
    await mailStore.archiveMessages([message.value.id], messageSource.value);
  } catch (err) {
    console.warn('[message-view] archive failed', err?.message ?? err);
  }
}

async function toggleStar() {
  if (props.imap) return emit('imapAction', { type: 'star', value: !flagged.value });
  const row = message.value;
  if (row) await mailStore.markManyFlagged([row.id], !flagged.value, { ...messageSource.value, rows: [row] });
}

async function toggleSeen() {
  if (props.imap) return emit('imapAction', { type: 'seen', value: !seen.value });
  const row = message.value;
  if (row) await mailStore.markManySeen([row.id], !seen.value, { ...messageSource.value, rows: [row] });
}

// Whitelisting only makes sense for messages currently in the Junk
// folder; the toolbar button is gated on this. Archiving from Archive
// is a no-op, so that button is gated the same way.
const isInJunkFolder = computed(() => messageFolder.value?.role === 'junk');
const isInArchiveFolder = computed(() => messageFolder.value?.role === 'archive');
const canArchive = computed(() => props.imap ? props.imap.canArchive !== false : !isInArchiveFolder.value);
const canJunk = computed(() => props.imap ? props.imap.canJunk !== false : !isInJunkFolder.value);
const canWhitelistInJunk = computed(() => {
  const current = messageFolder.value;
  return current?.role === 'junk'
    && mailStore.primaryFolders.some((folder) => folder.id === current.id);
});
const whitelisting = ref(false);

async function whitelistSender() {
  if (!message.value || whitelisting.value) return;
  whitelisting.value = true;
  try {
    await mailStore.whitelistSender(message.value.id, messageSource.value);
  } catch (err) {
    console.warn('[message-view] whitelist failed', err?.message ?? err);
  } finally {
    whitelisting.value = false;
  }
}

async function junk() {
  if (props.imap) return emit('imapAction', { type: 'junk' });
  if (!message.value) return;
  try {
    await mailStore.junkMessages([message.value.id], messageSource.value);
  } catch (err) {
    console.warn('[message-view] junk failed', err?.message ?? err);
  }
}

// Send Later: a scheduled message renders through the normal detail
// view. While its submission is pending the toolbar is read-only and the
// banner owns Cancel Send; a settled row keeps the ordinary toolbar and
// only shows the banner while its filing handoff is in flight. Either
// way the Date row is labeled with the send time.
const scheduledStatus = computed(() => {
  const value = message.value?.scheduled_undo_status;
  return value === 'pending' || value === 'final' || value === 'canceled'
    ? value
    : null;
});
const hasScheduledBanner = computed(() => scheduledStatus.value != null);
const isPendingScheduled = computed(() => isScheduledMessage(message.value));
const cancelingScheduled = ref(false);

function describeTimeUntil(ms) {
  const target = Number(ms);
  if (!Number.isFinite(target)) return '';
  const diffMs = target - Date.now();
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const minutes = Math.round(diffMs / 60_000);
  if (Math.abs(minutes) < 60) return rtf.format(minutes, 'minute');
  const hours = Math.round(diffMs / 3_600_000);
  if (Math.abs(hours) < 48) return rtf.format(hours, 'hour');
  return rtf.format(Math.round(diffMs / 86_400_000), 'day');
}

const scheduledBannerText = computed(() => {
  const sendAt = message.value?.sent_at;
  switch (scheduledStatus.value) {
    case 'pending': {
      const relative = describeTimeUntil(sendAt);
      return `Scheduled to send ${fmtDate(sendAt)}${relative ? ` (${relative})` : ''}.`;
    }
    case 'final':
      return 'This message was sent and is moving to your Sent folder.';
    case 'canceled':
      return 'Sending was canceled; this message is moving back to Drafts.';
    default:
      return '';
  }
});

async function cancelScheduledSend() {
  if (!message.value || cancelingScheduled.value) return;
  cancelingScheduled.value = true;
  try {
    await mailStore.cancelScheduledSend(message.value.id);
  } catch (err) {
    console.warn('[message-view] cancel scheduled send failed', err?.message ?? err);
  } finally {
    cancelingScheduled.value = false;
  }
}

async function destroy() {
  if (props.imap) {
    emit('imapAction', { type: 'trash' });
    return;
  }
  if (!message.value) return;
  try {
    await mailStore.destroyMessage(message.value.id, messageSource.value);
  } catch (err) {
    // The store has already populated mailStore.error with a
    // human-readable string in describeMutationFailure. Suppress the
    // unhandled-rejection so Vue does not log "Unhandled error during
    // execution of native event handler"; we have already surfaced
    // the failure to the user via mailStore.error.
    console.warn('[message-view] delete failed', err?.message ?? err);
  }
}

function readerShortcut(action: ShortcutAction | undefined) {
  switch (action) {
    case 'archive': return canArchive.value && !actionsDisabled.value ? archive : undefined;
    case 'delete': return canDelete.value && !actionsDisabled.value ? destroy : undefined;
    case 'toggleStar': return !actionsDisabled.value ? toggleStar : undefined;
    case 'toggleRead': return !actionsDisabled.value ? toggleSeen : undefined;
    case 'reply': return canRespond.value ? reply : undefined;
    case 'replyAll': return canRespond.value ? replyAll : undefined;
    case 'forward': return canRespond.value ? forward : undefined;
    case 'openTagMenu': return canTagMessage.value && !actionsDisabled.value ? toggleTagMenu : undefined;
    default: return undefined;
  }
}

const responseActions = [
  { label: 'Forward', icon: forwardIcon, shortcut: 'forward', size: 'secondary', run: forward, inlineKind: undefined },
  { label: 'Reply', icon: replyIcon, shortcut: 'reply', size: 'thread-narrow', run: reply, inlineKind: 'reply' },
  { label: 'Reply All', icon: replyAllIcon, shortcut: 'replyAll', size: 'secondary', run: replyAll, inlineKind: 'reply-all' },
] as const;

const overflowActions = computed(() => [
  ...(!isPendingScheduled.value ? [
    { label: tagStackLabel.value, run: () => toggleTagMenu(overflowTrigger()), size: 'compact', hidden: !canTagMessage.value, disabled: actionsDisabled.value },
    { label: seenLabel.value, run: toggleSeen, size: 'compact', disabled: actionsDisabled.value },
    { label: 'Archive', run: archive, size: 'narrow', hidden: !canArchive.value, disabled: actionsDisabled.value },
    { label: 'Mark as junk', run: junk, size: 'secondary', hidden: !canJunk.value, disabled: actionsDisabled.value },
    { label: 'Not Junk — whitelist sender and move to Inbox', run: whitelistSender, size: 'secondary', hidden: !canWhitelistInJunk.value, disabled: whitelisting.value },
    { label: 'Delete', run: destroy, size: 'thread-narrow', hidden: !canDelete.value, disabled: actionsDisabled.value },
    ...responseActions.map(({ label, run, size }) => ({ label, run, size, disabled: !canRespond.value })),
  ] : []),
  { label: 'Print email', run: printOpenMessage, size: 'secondary', disabled: !canPrint.value },
  { label: `View this message in ${forceLightBody.value ? 'dark' : 'light'} mode`, run: toggleBodyLightMode, size: 'secondary', hidden: !canForceLightBody.value },
  { label: `${props.maximized ? 'Restore' : 'Maximize'} message view`, run: toggleMaximized, size: 'secondary' },
].filter(({ hidden }) => !hidden));

function runOverflowAction(event: MouseEvent, run: () => unknown) {
  closeContainingDropdown(event, true);
  void run();
}

function closeMessageView() {
  if (props.backLabel) {
    emit('back');
    return;
  }
  if (!navigation?.closeReader()) mailStore.selectMessage(null);
  mailStore.clearSelection();
}

defineExpose({ focusReader: () => messageViewEl.value?.focus({ preventScroll: true }) });
</script>

<template>
  <section
    ref="messageViewEl"
    class="message-view"
    :class="{ 'message-view--conversation': inConversation }"
    aria-label="Message detail"
    tabindex="-1"
    @keydown="onReadingKeyDown"
  >
    <div v-if="!viewMessage" class="message-view__empty">
      <p>Select a message to read it.</p>
    </div>
    <article v-else class="message-view__article">
      <Teleport :to="inlineToolbarTarget" :disabled="!inConversation || !inlineToolbarTarget">
      <header class="message-view__header" role="group" aria-label="Message toolbar">
        <AppIconButton
          v-if="showBack"
          class="message-view__action message-view__action--back"
          :title="backLabel ?? 'Back'"
          :aria-label="backLabel ?? 'Back'"
          @click="closeMessageView"
        >
          <ArrowLeft class="message-view__toolbar-icon" :size="18" :stroke-width="1.65" />
        </AppIconButton>
        <!-- Contextual: only in the Junk folder. Labeled and set apart at
             the leading edge so it reads as a folder-specific action,
             not one of the always-present icon buttons. -->
        <button
          v-if="!imap && canWhitelistInJunk"
          class="message-view__action message-view__action--whitelist" data-toolbar-size="secondary"
          type="button"
          :disabled="whitelisting"
          @click="whitelistSender"
          title="Whitelist sender and move to Inbox"
          aria-label="Not Junk — whitelist sender and move to Inbox"
        >
          <span class="message-view__whitelist-label">Not Junk</span>
        </button>
        <!-- A pending scheduled message is read-only: the toolbar keeps
             only Back and the view-mode toggle, and the banner below
             owns Cancel Send. -->
        <template v-if="!isPendingScheduled">
          <!-- The message's tag stack (MK-6.5); opens the tag menu. -->
          <AppIconButton
            v-if="canTagMessage"
            ref="tagMenuButton"
            class="message-view__action message-view__action--tags" data-toolbar-size="compact"
            :title="actionTitle(tagStackLabel, 'openTagMenu')"
            :aria-label="tagStackLabel"
            aria-haspopup="dialog"
            :aria-expanded="tagMenuAnchor !== null"
            :disabled="actionsDisabled && tagMenuAnchor === null"
            data-tag-picker-trigger
            @click="toggleTagMenu()"
          >
            <MessageTagStack :tags="messageTags" />
          </AppIconButton>
          <AppIconButton
            class="message-view__action"
            aria-label="Star"
            :title="actionTitle(starLabel, 'toggleStar')"
            :aria-pressed="flagged"
            :disabled="actionsDisabled"
            @click="toggleStar"
          >
            <Star :size="17" :stroke-width="1.75" :fill="flagged ? '#facc15' : 'none'" />
          </AppIconButton>
          <AppIconButton
            class="message-view__action"
            data-toolbar-size="compact"
            :aria-label="seenLabel"
            :title="actionTitle(seenLabel, 'toggleRead')"
            :disabled="actionsDisabled"
            @click="toggleSeen"
          >
            <component :is="seen ? Mail : MailOpen" :size="17" :stroke-width="1.75" />
          </AppIconButton>
          <AppIconButton v-if="canArchive" class="message-view__action" data-toolbar-size="narrow" :disabled="actionsDisabled" @click="archive" :title="actionTitle('Archive', 'archive')" aria-label="Archive">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--folder" aria-hidden="true" v-html="archiveIcon" />
          </AppIconButton>
          <AppIconButton v-if="canJunk" class="message-view__action" data-toolbar-size="secondary" :disabled="actionsDisabled" @click="junk" title="Junk" aria-label="Mark as junk">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--folder" aria-hidden="true" v-html="junkIcon" />
          </AppIconButton>
          <AppIconButton v-if="canDelete" class="message-view__action" data-toolbar-size="thread-narrow" danger :disabled="actionsDisabled" @click="destroy" :title="actionTitle('Delete', 'delete')" aria-label="Delete">
            <Trash2 class="message-view__toolbar-icon" :size="18" :stroke-width="1.65" />
          </AppIconButton>
          <AppIconButton v-for="action in responseActions" :key="action.shortcut" class="message-view__action"
            :data-toolbar-size="action.size" :disabled="!canRespond" :title="actionTitle(action.label, action.shortcut)"
            :aria-label="action.label" @click="action.run">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--shape" aria-hidden="true" v-html="action.icon" />
          </AppIconButton>
        </template>
        <div class="message-view__view-actions" data-toolbar-size="secondary">
        <AppIconButton
          class="message-view__action"
          aria-label="Print email"
          title="Print email"
          :disabled="!canPrint"
          @click="printOpenMessage"
        >
          <Printer :size="17" :stroke-width="1.75" aria-hidden="true" />
        </AppIconButton>
        <AppIconButton
          v-if="canForceLightBody"
          class="message-view__action message-view__action--view-mode"
          :aria-pressed="forceLightBody"
          :title="forceLightBody ? 'View this message in dark mode' : 'View this message in light mode'"
          :aria-label="forceLightBody ? 'View this message in dark mode' : 'View this message in light mode'"
          @click="toggleBodyLightMode"
        >
          <Moon v-if="forceLightBody" :size="16" :stroke-width="1.75" />
          <Sun v-else :size="16" :stroke-width="1.75" />
        </AppIconButton>
        <MaximizeButton
          class="message-view__action message-view__action--maximize"
          :maximized="maximized"
          surface="message view"
          @toggle="toggleMaximized"
        />
        </div>
        <AttentionActionMenu ref="overflowMenu" class="message-view__overflow" label="Message actions">
          <button v-for="action in overflowActions" :key="action.label" class="app-dropdown__item message-view__menu-item"
            :data-overflow-size="action.size" type="button" role="menuitem" tabindex="-1" :disabled="action.disabled"
            @click="runOverflowAction($event, action.run)">{{ action.label }}</button>
        </AttentionActionMenu>
      </header>
      </Teleport>
      <TagPickerPopover
        :anchor="tagMenuAnchor"
        :targets="messageTagTargets"
        :definitions="pickerDefinitions"
        :additional-tags="gmailTags"
        :busy="actionsDisabled"
        :trigger="tagMenuTrigger"
        :align="tagMenuTrigger === overflowTrigger() ? 'end' : 'start'"
        label="Tags"
        @close="closeTagMenu"
        @toggle="setMessageTag"
        @clear="clearMessageTags"
        @manage="manageTags"
      />
      <div v-if="hasScheduledBanner" class="message-view__scheduled" role="status">
        <Clock :size="16" :stroke-width="1.75" aria-hidden="true" />
        <span class="message-view__scheduled-text">{{ scheduledBannerText }}</span>
        <button
          v-if="isPendingScheduled"
          class="message-view__scheduled-cancel"
          type="button"
          :disabled="cancelingScheduled"
          @click="cancelScheduledSend"
        >
          {{ cancelingScheduled ? 'Canceling…' : 'Cancel send' }}
        </button>
      </div>
      <div ref="bodyScrollEl" class="message-view__body" tabindex="0" aria-label="Message body">
        <section class="message-view__details" aria-label="Message header">
          <div v-if="!inConversation" class="message-view__title">
            <h2>{{ viewMessage.subject || '(no subject)' }}</h2>
          </div>
          <div class="message-view__identity">
            <MessageReaderAvatar :sender="viewMessage.from_text" />
            <div class="message-view__participants">
              <h3 v-if="disclosure" class="message-view__sender-heading">
                <button :id="disclosure.triggerId" type="button" data-conversation-toggle
                  class="message-view__sender message-view__sender-toggle"
                  aria-expanded="true" :aria-controls="disclosure.panelId"
                  :aria-label="`Collapse message from ${senderText}`" title="Collapse message"
                  @click="disclosure.collapse">{{ senderText }}</button>
              </h3>
              <div v-else class="message-view__sender" :title="viewMessage.from_text || undefined">{{ senderText }}</div>
              <button type="button" class="message-view__details-toggle" :aria-expanded="headerExpanded"
                :aria-controls="metadataId" :aria-label="detailsLabel"
                @click="headerExpanded = !headerExpanded">
                <span :title="viewMessage.to_text || undefined">{{ recipientText }}</span>
                <ChevronDown :size="14" aria-hidden="true" />
              </button>
            </div>
            <span v-if="displayedDate" class="message-view__date" :title="fmtDate(displayedDate)">{{ readerDate(displayedDate) }}</span>
            <div v-if="inConversation" ref="inlineToolbarTarget" class="message-view__inline-toolbar" />
          </div>
          <p v-if="inConversation && conversationSubject != null && baseThreadSubject(viewMessage.subject) !== baseThreadSubject(conversationSubject)"
            class="message-view__changed-subject">{{ viewMessage.subject || '(no subject)' }}</p>
          <dl v-show="headerExpanded" :id="metadataId" class="message-view__metadata" aria-label="Message details">
            <div class="message-view__metadata-row">
              <dt>From</dt>
              <dd>{{ viewMessage.from_text || '(no sender)' }}</dd>
            </div>
            <div v-if="viewMessage.to_text" class="message-view__metadata-row"><dt>To</dt><dd>{{ viewMessage.to_text }}</dd></div>
            <div v-if="ccText" class="message-view__metadata-row"><dt>Cc</dt><dd>{{ ccText }}</dd></div>
            <div v-if="bccText" class="message-view__metadata-row"><dt>Bcc</dt><dd>{{ bccText }}</dd></div>
            <div class="message-view__metadata-row">
              <dt>{{ hasScheduledBanner ? 'Send at' : 'Date' }}</dt>
              <dd>{{ fmtDate(displayedDate) }}</dd>
            </div>
          </dl>
          <div v-if="messageTags.length > 0" class="message-view__tags" aria-label="Tags" data-message-tags>
            <MessageTagChip v-for="tag in messageTags" :key="tag.keyword" :tag="tag" :removable="canTagMessage"
              @remove="setMessageTag(tag.keyword, false)" />
          </div>
        </section>
        <p v-if="imap?.actionError" class="message-view__placeholder" role="alert">{{ imap.actionError }}</p>
        <p v-if="!bodyLoaded && imap?.preview" class="message-view__placeholder message-view__loading-preview">
          {{ imap.preview }}
        </p>
        <template v-for="row in attachmentRows" :key="row.key">
          <TlsReportPreview
            v-if="row.showPreview && row.tlsReport"
            :report="row.tlsReport"
            @hide="previewAttachment(row.key)"
          />
        </template>
        <div
          v-if="iframeSrcDoc"
          ref="htmlShellRef"
          class="message-view__html-shell"
        >
          <iframe
            ref="iframeRef"
            class="message-view__html-frame"
            :srcdoc="iframeSrcDoc"
            :sandbox="IFRAME_SANDBOX"
            :style="{
              height: `${iframeHeight}px`,
              backgroundColor: iframeBackground,
            }"
            title="Message body"
            @load="onIframeLoad"
          />
        </div>
        <div v-else-if="textHtml" class="message-view__text" v-html="textHtml" />
        <p v-else-if="imap?.bodyError" class="message-view__placeholder" role="alert">{{ imap.bodyError }}</p>
        <p v-else-if="jmap?.error" class="message-view__placeholder" role="alert">{{ jmap.error }}</p>
        <p v-else-if="!bodyLoaded" class="message-view__placeholder" role="status">
          {{ imap?.retrying ? 'Download interrupted. Retrying…' : authStore.isOfflineSession && message?.body_fetched_at == null
            ? 'Reconnect to download this message.'
            : 'Loading message…' }}
        </p>
        <p v-else class="message-view__placeholder">This message has no body.</p>
        <MessageAttachmentPreviews
          :rows="attachmentRows"
          @preview="previewAttachment"
        />
        <div v-if="canRespond && bodyLoaded && !isPendingScheduled && !message?.is_draft"
          :key="viewMessageId" class="message-view__quick-reply">
          <div v-show="!inlineReplyOpen" class="message-view__quick-reply-actions">
            <AppButton v-for="action in responseActions" :key="action.shortcut" variant="outline"
              :aria-label="action.inlineKind ? `Quick ${action.label.toLowerCase()}` : undefined"
              @click="action.inlineKind ? quickReply(action.inlineKind, $event) : action.run()">
              <template #iconLeft>
                <span class="message-view__toolbar-icon--shape" aria-hidden="true" v-html="action.icon" />
              </template>
              {{ action.label }}
            </AppButton>
          </div>
          <div ref="inlineReplyTarget" />
        </div>
      </div>
      <MessageAttachmentBar
        :context-key="viewMessageId"
        :rows="attachmentRows"
        @preview="previewAttachment"
        @download="downloadAttachment"
        @retry="retryAttachment"
      />
      <PdfViewerDialog
        v-if="openedPdf"
        :key="openedPdf.name"
        :blob="openedPdf.blob"
        :name="openedPdf.name"
        @close="closePdf"
      />
    </article>
  </section>
</template>

<style scoped>
.message-view {
  /* The article (when a message is selected) or the empty placeholder
   * is the sole grid item here, and we want it to fill the column.
   * The header/body split lives one level down, on .message-view__article. */
  background: var(--panel);
  display: grid;
  grid-template-rows: 1fr;
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.message-view__article {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  container: message-reader / inline-size;
  --message-content-inset: 20px;
  --message-content-trailing-inset: 16px;
  --message-html-edge-inset: 8px;
  --message-toolbar-edge-inset: 12px;
}
.message-view--conversation { height: auto; }
.message-view--conversation .message-view__article {
  --message-content-inset: var(--conversation-text-inset, 64px);
  --message-content-trailing-inset: var(--conversation-gutter, 18px);
}
.message-view--conversation .message-view__body { overflow: clip; }
.message-view__menu-item { grid-template-columns: minmax(0, 1fr); }
.message-view__quick-reply { margin: 12px var(--message-content-trailing-inset) 14px var(--message-content-inset); }
.message-view__quick-reply-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.message-view__quick-reply-actions :deep(.app-button.outline) {
  color: color-mix(in srgb, var(--accent) 82%, var(--text));
}
.message-view__quick-reply-actions .message-view__toolbar-icon--shape { width: 16px; height: 16px; }
.message-view__empty {
  display: grid;
  flex: 1 1 auto;
  min-height: 0;
  place-items: center;
  height: 100%;
  color: var(--muted);
}
.message-view__header {
  display: flex;
  flex: 0 0 auto;
  gap: 3px;
  align-items: center;
  min-width: 0;
  min-height: 49px;
  padding: 6px var(--message-toolbar-edge-inset);
  border-bottom: 1px solid var(--border-soft);
}
.message-view__overflow,
.message-view__menu-item[data-overflow-size] { display: none; }
@container message-reader (max-width: 625px) {
  .message-view__header [data-toolbar-size="secondary"] { display: none; }
  .message-view__overflow { display: block; margin-inline-start: auto; }
  .message-view__menu-item[data-overflow-size="secondary"] { display: grid; }
}
@container message-reader (max-width: 420px) {
  .message-view__header [data-toolbar-size="compact"] { display: none; }
  .message-view__menu-item[data-overflow-size="compact"] { display: grid; }
}
@container message-reader (max-width: 250px) {
  .message-view__header [data-toolbar-size="narrow"] { display: none; }
  .message-view__menu-item[data-overflow-size="narrow"] { display: grid; }
}
.message-view__details {
  min-width: 0;
  padding: 14px var(--message-content-trailing-inset) 14px var(--message-content-inset);
  border-bottom: 1px solid var(--border-soft);
}
.message-view__identity { display: flex; align-items: center; gap: 10px; min-width: 0; }
.message-view--conversation .message-view__details {
  padding-block: 11px 6px;
  padding-inline-start: var(--conversation-gutter, 18px);
  border-bottom: 0;
}
.message-view--conversation .message-view__identity {
  gap: var(--conversation-avatar-gap, 10px);
}
.message-view--conversation :is(.message-view__metadata, .message-view__tags, .message-view__changed-subject) {
  margin-inline-start: calc(36px + var(--conversation-avatar-gap, 10px));
}
.message-view__changed-subject {
  margin-block: 5px 0;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.message-view__inline-toolbar { flex: none; }
.message-view__inline-toolbar .message-view__header {
  min-height: 0;
  padding: 0;
  border: 0;
}
.message-view__inline-toolbar .message-view__header [data-toolbar-size="secondary"] { display: none; }
.message-view__inline-toolbar .message-view__overflow { display: block; }
.message-view__inline-toolbar .message-view__menu-item[data-overflow-size="secondary"] { display: grid; }
@container message-reader (max-width: 565px) {
  .message-view__inline-toolbar .message-view__header [data-toolbar-size="compact"] { display: none; }
  .message-view__inline-toolbar .message-view__menu-item[data-overflow-size="compact"] { display: grid; }
}
@container message-reader (max-width: 420px) {
  .message-view__inline-toolbar .message-view__header :is([data-toolbar-size="narrow"], [data-toolbar-size="thread-narrow"]) {
    display: none;
  }
  .message-view__inline-toolbar .message-view__menu-item:is([data-overflow-size="narrow"], [data-overflow-size="thread-narrow"]) {
    display: grid;
  }
}
@container message-reader (max-width: 400px) {
  .message-view--conversation .message-view__identity {
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) auto;
    row-gap: 0;
  }
  .message-view--conversation .message-view__identity :deep(.message-reader-avatar) { grid-row: span 2; }
  .message-view--conversation .message-view__date { grid-area: 2 / 2; }
  .message-view__inline-toolbar { grid-area: 1 / 3 / span 2; }
}

.message-view__participants { flex: 1; min-width: 0; }
.message-view__sender,
.message-view__details-toggle span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.message-view__sender { font-size: 14px; font-weight: 650; }
.message-view__sender-heading { margin: 0; font: inherit; }
.message-view__sender-toggle {
  display: block;
  max-inline-size: 100%;
  min-block-size: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-align: start;
  cursor: pointer;
}
.message-view__sender-toggle:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.message-view__sender-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.message-view__details-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  margin-inline-start: -4px;
  padding: 2px 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.message-view__details-toggle:hover { background: var(--control-hover-bg); color: var(--text); }
.message-view__details-toggle:focus-visible { outline: 2px solid var(--accent); }
.message-view__details-toggle :deep(svg) { flex: none; }
.message-view__details-toggle[aria-expanded="true"] :deep(svg) { rotate: 180deg; }
/* Send Later status strip, rendered above the normal metadata header. */
.message-view__scheduled {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 10px var(--message-content-trailing-inset) 10px var(--message-content-inset);
  border-bottom: 1px solid var(--border-soft);
  background: color-mix(in srgb, var(--accent) 12%, var(--panel));
  color: var(--text);
  font-size: 13px;
}
.message-view__scheduled-text {
  min-width: 0;
  flex: 1 1 auto;
}
.message-view__scheduled-cancel {
  flex: 0 0 auto;
  padding: 5px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border));
  border-radius: 6px;
  background: var(--panel);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s ease;
}
.message-view__scheduled-cancel:hover {
  background: var(--rowHover);
}
.message-view__scheduled-cancel:disabled {
  opacity: 0.5;
  cursor: default;
}
.message-view__metadata {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  min-width: 0;
  column-gap: 12px;
  row-gap: 6px;
  margin: 10px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--panel2);
  font-size: 12px;
}
.message-view__metadata-row {
  display: contents;
}
.message-view__metadata dt {
  color: var(--muted);
  font-weight: 600;
  text-align: left;
}
.message-view__metadata dd {
  min-width: 0;
  margin: 0;
  color: var(--text);
  overflow-wrap: anywhere;
  white-space: normal;
}
.message-view__title h2 {
  margin: 0 0 12px;
  font-size: 18px;
  font-weight: 650;
  line-height: 1.3;
  overflow-wrap: anywhere;
  white-space: normal;
}
.message-view__date { flex: none; color: var(--muted); font-size: 12px; }
.message-view__tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  margin-block-start: 10px;
}
/* Sized to its stack (three icons and "+N" run past 34px). */
.message-view__header .message-view__action--tags {
  width: auto;
  min-width: 34px;
  flex: 0 0 auto;
  padding: 0 6px;
}
/* Whitelist ("Not junk") is a contextual, Junk-only action. It leads
   the action group at the toolbar's leading edge, set apart from the
   always-present icon buttons by a trailing margin. Styled as a filled
   accent button matching the New Message button so it reads as the
   primary action for a junk message. */
.message-view__action--whitelist {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: auto;
  height: 34px;
  flex: 0 0 auto;
  padding: 0 12px;
  margin-inline-end: 10px;
  background: var(--accent);
  color: #fff;
  border: 1px solid color-mix(in srgb, var(--accent) 80%, #000);
  border-radius: 6px;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  white-space: nowrap;
  box-shadow: 0 1px 2px color-mix(in srgb, #000 16%, transparent);
  transition: filter 0.12s ease, box-shadow 0.12s ease;
}
.message-view__action--whitelist:hover {
  background: var(--accent);
  color: #fff;
  filter: brightness(1.04);
  box-shadow: 0 2px 5px color-mix(in srgb, #000 18%, transparent);
}
.message-view__action--whitelist:disabled,
.message-view__action--whitelist:disabled:hover {
  opacity: 0.5;
  filter: none;
  background: var(--accent);
  color: #fff;
}
.message-view__action--back { margin-inline-end: 4px; }
/* View option, not a mail action — sits at the trailing edge. */
.message-view__view-actions {
  display: flex;
  gap: 6px;
  margin-left: auto;
}
.message-view__action--view-mode[aria-pressed="true"] {
  background: var(--control-hover-bg);
  color: var(--text);
  box-shadow: inset 0 0 0 1px var(--control-hover-border);
}
.message-view__toolbar-icon {
  width: 18px;
  height: 18px;
  display: block;
  fill: none;
  stroke: currentColor;
  shape-rendering: geometricPrecision;
}
.message-view__toolbar-icon--shape {
  width: 20px;
  height: 20px;
  fill: currentColor;
  stroke: none;
}
.message-view__toolbar-icon--shape :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
.message-view__toolbar-icon--shape :deep([fill="context-fill"]) {
  fill: transparent;
}
.message-view__toolbar-icon--shape :deep([fill="context-stroke"]) {
  fill: currentColor;
}
.message-view__toolbar-icon--folder {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: none;
}
.message-view__toolbar-icon--folder :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
.message-view__toolbar-icon--folder :deep([fill="context-fill"]) {
  fill: color-mix(in srgb, currentColor 20%, transparent);
}
.message-view__toolbar-icon--folder :deep([fill="context-stroke"]) {
  fill: currentColor;
}

.message-view__body {
  /* The iframe is the sole rendering path for HTML message bodies.
   * It carries its own document, so alignment is applied to the frame
   * itself instead of rewriting the email's internal layout. The iframe
   * document owns the canvas color so simple HTML can follow the app
   * theme while styled emails keep their own design. */
  flex: 0 1 auto;
  overflow-y: auto;
  overflow-x: hidden;
  min-width: 0;
  min-height: 0;
}
.message-view__html-shell {
  margin: 16px var(--message-html-edge-inset) 0;
}
.message-view--conversation .message-view__html-shell {
  margin: 4px var(--message-content-trailing-inset) 0 var(--message-content-inset);
}
.message-view__html-frame {
  display: block;
  width: 100%;
  border: 0;
  /* Height is driven imperatively from onIframeLoad once the document
   * has laid out; min-height is the floor for the first paint when
   * the body viewport is not measurable yet. Fit-to-width for emails
   * with fixed widths is handled by CSS `zoom` on the iframe document
   * (set from onIframeLoad), not by an outer transform — that keeps the
   * iframe's outer box and content in the same coordinate space so a
   * ResizeObserver on the host shell cannot feedback-loop with itself. */
  min-height: 120px;
  background: var(--panel);
}
.message-view__text {
  margin: 0;
  padding: 16px var(--message-content-trailing-inset) 10px var(--message-content-inset);
  font-size: 14px;
  line-height: 1.55;
  /* Preserve the message's own line breaks and spacing (issue #25)
   * while still wrapping long lines and unbreakable tokens (URLs) so
   * the reading pane never needs horizontal scrolling. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text);
}
.message-view__text :deep(a) {
  color: var(--accent);
}
.message-view--conversation .message-view__text { padding-block-start: 8px; }
/* Quoted text, styled like Thunderbird Desktop: the `>` markers are
 * stripped and each nesting level gets a coloured left bar from the
 * Tango palette (comm-central messageQuotes.css), cycling every five
 * levels. The quoted text itself is not recoloured. */
.message-view__text :deep(blockquote.pt-quote) {
  margin: 1ex 0;
  padding: 0.4ex 1ex;
  border-inline-start: 2px solid rgb(114, 159, 207); /* Sky Blue 1 */
}
.message-view__text :deep(blockquote.pt-quote--l2) {
  border-inline-start-color: rgb(173, 127, 168); /* Plum 1 */
}
.message-view__text :deep(blockquote.pt-quote--l3) {
  border-inline-start-color: rgb(138, 226, 52); /* Chameleon 1 */
}
.message-view__text :deep(blockquote.pt-quote--l4) {
  border-inline-start-color: rgb(252, 175, 62); /* Orange 1 */
}
.message-view__text :deep(blockquote.pt-quote--l5) {
  border-inline-start-color: rgb(233, 185, 110); /* Chocolate 1 */
}
.message-view__placeholder { margin: 0; padding: 14px var(--message-content-trailing-inset) 0 var(--message-content-inset); color: var(--muted); }
.message-view__loading-preview { color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; }

@media (max-width: 639px) {
  .message-view__article {
    --message-content-inset: 12px;
    --message-content-trailing-inset: 12px;
    --message-html-edge-inset: 6px;
    --message-toolbar-edge-inset: 6px;
  }
  .message-view__header { min-height: 46px; padding-block: 3px; }
  .message-view__title h2 { font-size: 16px; }
  .message-view__details { padding-block: 10px; }
  .message-view__quick-reply-actions { gap: 4px; }
  .message-view__quick-reply-actions :deep(.app-button) { padding-inline: 7px; }
}
@media (pointer: coarse) {
  .message-view__header :deep(.app-icon-button),
  .message-view__overflow :deep(.app-dropdown__summary) { width: 40px; height: 40px; flex-basis: 40px; }
  .message-view__details-toggle { min-height: 24px; }
}
</style>
