<script lang="ts">
export interface ConversationReaderMessage {
  key: string;
  sender: string;
  from?: string | null;
  subject?: string | null;
  preview?: string | null;
  timestamp: number;
  unread?: boolean;
}
export interface ConversationDisclosure {
  triggerId: string;
  panelId: string;
  collapse: () => void;
}
</script>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { ArrowLeft } from '@lucide/vue';

import { fmtDate } from '../utils/message-row-presentation';
import { baseThreadSubject } from '../utils/mail-threads';
import AppIconButton from './AppIconButton.vue';
import MessageReaderAvatar from './MessageReaderAvatar.vue';

const props = withDefaults(defineProps<{
  subject: string | null | undefined;
  messages: readonly ConversationReaderMessage[];
  activeKey: string;
  backLabel?: string;
  inline?: boolean;
}>(), { backLabel: 'Back to messages' });

const emit = defineEmits<{
  back: [];
  expand: [key: string];
}>();

const id = useId();
const titleId = `${id}-subject`;
const timeline = ref<HTMLDivElement | null>(null);
const expanded = ref(new Set<string>());
const summaryId = (key: string) => `${id}-summary-${encodeURIComponent(key)}`;
const panelId = (key: string) => `${id}-panel-${encodeURIComponent(key)}`;
function readablePreview(preview: string | null | undefined) {
  return preview
    ?.replace(/!?\[([^\]\n]*)\]\(https?:\/\/[^\s)]+\)/gi, '$1')
    .replace(/<\/?(?:img|a|p|br|div|span|table|thead|tbody|tr|td|th)\b[^>]*(?:>|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const messages = computed(() => [...props.messages].sort((a, b) => a.timestamp - b.timestamp).map((message) => {
  const date = new Date(message.timestamp);
  return {
    ...message,
    preview: readablePreview(message.preview),
    date: fmtDate(message.timestamp),
    dateTime: Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
    changedSubject: baseThreadSubject(message.subject) !== baseThreadSubject(props.subject) ? message.subject : undefined,
  };
}));
async function toggleMessage(key: string) {
  const triggerId = summaryId(key);
  const restoreFocus = document.getElementById(triggerId) === document.activeElement;
  if (expanded.value.has(key)) expanded.value.delete(key);
  else {
    expanded.value.add(key);
    emit('expand', key);
  }
  if (restoreFocus) {
    await nextTick();
    document.getElementById(triggerId)?.focus({ preventScroll: true });
  }
}

function disclosure(key: string): ConversationDisclosure {
  return { triggerId: summaryId(key), panelId: panelId(key), collapse: () => { void toggleMessage(key); } };
}

watch(() => props.messages, (items) => {
  const keys = new Set(items.map(({ key }) => key));
  for (const key of expanded.value) if (!keys.has(key)) expanded.value.delete(key);
});

watch(() => props.activeKey, async (key) => {
  if (!key) return;
  expanded.value.add(key);
  await nextTick();
  const list = timeline.value;
  const message = document.getElementById(summaryId(key))?.closest('li');
  if (!list || !message || !list.contains(message)) return;
  const top = message.getBoundingClientRect().top - list.getBoundingClientRect().top;
  const contextHeight = Math.min(112, list.clientHeight / 4);
  if (top < 0 || top > list.clientHeight / 2) list.scrollTop += top - contextHeight;
}, { immediate: true });
</script>

<template>
  <section class="conversation-reader" :class="{ 'conversation-reader--inline': inline }"
    :aria-labelledby="inline ? undefined : titleId" :aria-label="inline ? subject || '(no subject)' : undefined">
    <header v-if="!inline" class="conversation-reader__header">
      <div class="conversation-reader__toolbar" role="group" aria-label="Conversation toolbar">
        <AppIconButton :title="backLabel" :aria-label="backLabel" @click="emit('back')">
          <ArrowLeft :size="18" :stroke-width="1.65" aria-hidden="true" />
        </AppIconButton>
        <div v-if="$slots.actions" class="conversation-reader__actions" role="group" aria-label="Conversation actions"><slot name="actions" /></div>
      </div>
      <h2 :id="titleId" class="conversation-reader__title">{{ subject || '(no subject)' }}</h2>
    </header>

    <div ref="timeline" class="conversation-reader__scroll">
      <ol class="conversation-reader__stack" role="list" aria-label="Messages in conversation">
        <li v-for="message in messages" :key="message.key" class="conversation-reader__message"
          :class="{ 'conversation-reader__message--expanded': expanded.has(message.key) }">
          <h3 v-if="!expanded.has(message.key)" class="conversation-reader__summary-heading">
            <button :id="summaryId(message.key)" type="button" class="conversation-reader__summary"
              :aria-controls="panelId(message.key)" aria-expanded="false" data-conversation-toggle
              title="Expand message"
              @click="toggleMessage(message.key)">
              <MessageReaderAvatar :sender="message.from || message.sender" />
              <span class="conversation-reader__summary-text">
                <span class="conversation-reader__sender" :class="{ 'conversation-reader__sender--unread': message.unread }">
                  {{ message.sender || '(no sender)' }}<span v-if="message.unread" class="conversation-reader__unread-label">, unread</span>
                </span>
                <span v-if="message.changedSubject" class="conversation-reader__subject">{{ message.changedSubject }}</span>
                <span v-if="message.preview" class="conversation-reader__preview">{{ message.preview }}</span>
              </span>
              <time v-if="message.date" :datetime="message.dateTime" class="conversation-reader__date">{{ message.date }}</time>
            </button>
          </h3>
          <div v-show="expanded.has(message.key)" :id="panelId(message.key)"
            class="conversation-reader__detail" :aria-labelledby="summaryId(message.key)" role="region">
            <slot v-if="expanded.has(message.key)" :message-key="message.key" :subject="subject || ''" :disclosure="disclosure(message.key)" />
          </div>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
.conversation-reader {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  height: 100%;
  min-width: 0;
  min-height: 0;
  container: conversation-reader / inline-size;
  background: var(--panel);
  color: var(--text);
  --conversation-gutter: 18px;
  --conversation-avatar-gap: 10px;
  --conversation-text-inset: calc(var(--conversation-gutter) + 36px + var(--conversation-avatar-gap));
}
.conversation-reader--inline {
  grid-template-rows: minmax(0, 1fr);
  height: auto;
  max-height: var(--inline-reader-height, 65cqh);
}
.conversation-reader__header { min-width: 0; }
.conversation-reader__toolbar {
  display: flex;
  align-items: center;
  column-gap: 6px;
  min-width: 0;
  padding: 4px var(--conversation-gutter);
  border-block-end: 1px solid var(--border-soft);
}

.conversation-reader__title {
  margin: 0;
  padding: 14px var(--conversation-gutter) 10px var(--conversation-text-inset);
  overflow-wrap: anywhere;
  font-size: 18px;
  font-weight: 650;
  line-height: 1.3;
}

.conversation-reader__actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 3px;
}
.conversation-reader__scroll {
  overflow-y: auto;
  isolation: isolate;
  overscroll-behavior-y: contain;
  min-height: 0;
  min-width: 0;
}

.conversation-reader__stack {
  margin: 0;
  padding: 0 0 8px;
  list-style: none;
}

.conversation-reader__message {
  position: relative;
  min-width: 0;
}
.conversation-reader__message + .conversation-reader__message {
  border-block-start: 1px solid var(--border-soft);
}

.conversation-reader__summary-heading {
  margin: 0;
  font: inherit;
}
.conversation-reader__summary {
  display: flex;
  align-items: center;
  gap: var(--conversation-avatar-gap);
  width: 100%;
  min-height: 54px;
  padding: 8px var(--conversation-gutter);
  border: 0;
  background: transparent;
  color: inherit;
  text-align: start;
  font: inherit;
  cursor: pointer;
}

.conversation-reader__summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.conversation-reader__summary:hover {
  background: var(--control-hover-bg);
}

.conversation-reader__date {
  flex: 0 0 auto;
  color: var(--muted);
}

.conversation-reader__summary-text {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 2px;
  font-size: 14px;
}

.conversation-reader__sender,
.conversation-reader__subject,
.conversation-reader__preview {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conversation-reader__subject { font-size: 13px; }

.conversation-reader__sender--unread {
  font-weight: 650;
}

.conversation-reader__unread-label {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  white-space: nowrap;
  clip-path: inset(50%);
}

.conversation-reader__preview,
.conversation-reader__date {
  color: var(--muted);
  font-size: 0.8125rem;
}

.conversation-reader__detail { min-width: 0; }

@container conversation-reader (max-width: 515px) {
  .conversation-reader__detail { --conversation-text-inset: var(--conversation-gutter); }
  .conversation-reader__title {
    padding-inline-start: var(--conversation-gutter);
    font-size: 16px;
  }
}
@media (max-width: 639px) {
  .conversation-reader {
    --conversation-gutter: 10px;
    --conversation-avatar-gap: 8px;
  }
  .conversation-reader__toolbar { padding-block: 3px; }
}


@media (pointer: coarse) {
  .conversation-reader__toolbar :deep(.app-icon-button) {
    width: 40px;
    height: 40px;
    flex-basis: 40px;
  }
}
</style>
