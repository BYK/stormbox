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
</script>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { ArrowLeft, ChevronDown } from '@lucide/vue';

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
const stack = ref<HTMLOListElement | null>(null);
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
function toggleMessage(key: string) {
  if (expanded.value.has(key)) expanded.value.delete(key);
  else {
    expanded.value.add(key);
    emit('expand', key);
  }
}

watch(() => props.messages, (items) => {
  const keys = new Set(items.map(({ key }) => key));
  for (const key of expanded.value) if (!keys.has(key)) expanded.value.delete(key);
});

watch(() => props.activeKey, async (key) => {
  if (!key) return;
  expanded.value.add(key);
  await nextTick();
  const list = stack.value;
  const heading = document.getElementById(summaryId(key));
  if (!list || !heading) return;
  const top = heading.getBoundingClientRect().top - list.getBoundingClientRect().top;
  if (top < 0 || top > list.clientHeight / 3) list.scrollTop += top;
}, { immediate: true });
</script>

<template>
  <section class="conversation-reader" :class="{ 'conversation-reader--inline': inline }"
    :aria-labelledby="inline ? undefined : titleId" :aria-label="inline ? subject || '(no subject)' : undefined">
    <header class="conversation-reader__toolbar" aria-label="Conversation toolbar">
      <AppIconButton :title="backLabel" :aria-label="backLabel" @click="emit('back')">
        <ArrowLeft :size="18" :stroke-width="1.65" aria-hidden="true" />
      </AppIconButton>
      <h2 v-if="!inline" :id="titleId" class="conversation-reader__title">{{ subject || '(no subject)' }}</h2>
      <div v-if="$slots.actions" class="conversation-reader__actions" role="group" aria-label="Conversation actions"><slot name="actions" /></div>
    </header>

    <ol ref="stack" class="conversation-reader__stack" role="list" aria-label="Messages in conversation">
      <li v-for="message in messages" :key="message.key" class="conversation-reader__message"
        :class="{ 'conversation-reader__message--expanded': expanded.has(message.key) }">
        <div class="conversation-reader__heading">
          <h3 class="conversation-reader__summary-heading">
            <button :id="summaryId(message.key)" type="button" class="conversation-reader__summary"
              :aria-controls="panelId(message.key)" :aria-expanded="expanded.has(message.key)"
              :aria-label="expanded.has(message.key) ? `Collapse message from ${message.sender || '(no sender)'}` : undefined"
              :title="expanded.has(message.key) ? 'Collapse message' : undefined"
              @click="toggleMessage(message.key)">
              <MessageReaderAvatar v-if="!expanded.has(message.key)" :sender="message.from || message.sender" />
              <span v-if="!expanded.has(message.key)" class="conversation-reader__summary-text">
                <span class="conversation-reader__sender" :class="{ 'conversation-reader__sender--unread': message.unread }">
                  {{ message.sender || '(no sender)' }}<span v-if="message.unread" class="conversation-reader__unread-label">, unread</span>
                </span>
                <span v-if="message.changedSubject" class="conversation-reader__subject">{{ message.changedSubject }}</span>
                <span v-if="message.preview" class="conversation-reader__preview">{{ message.preview }}</span>
              </span>
              <time v-if="message.date && !expanded.has(message.key)" :datetime="message.dateTime" class="conversation-reader__date">{{ message.date }}</time>
              <ChevronDown :size="15" aria-hidden="true" class="conversation-reader__chevron" />
            </button>
          </h3>
        </div>
        <div v-show="expanded.has(message.key)" :id="panelId(message.key)"
          class="conversation-reader__detail" :aria-labelledby="summaryId(message.key)" role="region">
          <slot v-if="expanded.has(message.key)" :message-key="message.key" :subject="subject || ''" />
        </div>
      </li>
    </ol>

  </section>
</template>

<style scoped>
.conversation-reader {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  justify-items: center;
  height: 100%;
  min-width: 0;
  min-height: 0;
  container: conversation-reader / inline-size;
  background: var(--panel);
  color: var(--text);
}
.conversation-reader__toolbar {
  display: flex;
  align-items: center;
  column-gap: 6px;
  min-width: 0;
  width: min(100%, 64rem);
  padding: 4px 10px;
}

.conversation-reader__title {
  flex: 1;
  min-width: 0;
  margin: 0;
  padding: 4px 0;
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
.conversation-reader--inline .conversation-reader__actions { margin-inline-start: auto; }
@container conversation-reader (max-width: 515px) {
  .conversation-reader__toolbar { flex-wrap: wrap; }
  .conversation-reader__title {
    order: 1;
    flex-basis: 100%;
    padding-inline: 4px;
  }
}
.conversation-reader__stack {
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  isolation: isolate;
  overscroll-behavior-y: contain;
  min-height: 0;
  width: min(100%, 64rem);
  margin: 0;
  padding: 3px 10px 8px;
  list-style: none;
}

.conversation-reader__message {
  position: relative;
  flex: 0 0 auto;
  min-width: 0;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--panel);
}

.conversation-reader__message + .conversation-reader__message { margin-block-start: 6px; }
.conversation-reader__message:not(.conversation-reader__message--expanded) { background: var(--panel2); }

.conversation-reader__summary-heading {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  font: inherit;
}
.conversation-reader__heading { display: flex; align-items: center; }
.conversation-reader__message--expanded .conversation-reader__heading {
  position: absolute;
  z-index: 1;
  inset-block-start: 10px;
  inset-inline-end: 6px;
}
.conversation-reader__message--expanded .conversation-reader__summary {
  justify-content: center;
  width: 34px;
  min-height: 34px;
  padding: 0;
  border-radius: 6px;
}

.conversation-reader__summary {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 52px;
  padding: 7px 12px;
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

.conversation-reader__summary[aria-expanded="true"] .conversation-reader__chevron {
  rotate: 180deg;
}

.conversation-reader__chevron,
.conversation-reader__date {
  flex: 0 0 auto;
  color: var(--muted);
}

.conversation-reader__summary-text {
  display: grid;
  flex: 1;
  min-width: 0;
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

.conversation-reader__detail { min-width: 0; border-radius: inherit; }

@media (max-width: 639px) {
  .conversation-reader__toolbar { padding: 3px 6px; }
  .conversation-reader__title { font-size: 16px; }
  .conversation-reader__stack { padding: 6px; }
  .conversation-reader__summary { gap: 8px; padding-inline: 8px; }
  .conversation-reader__message--expanded .conversation-reader__heading { inset-block-start: 8px; }
}

@media (pointer: coarse) {
  .conversation-reader__toolbar :deep(.app-icon-button),
  .conversation-reader__message--expanded .conversation-reader__summary {
    width: 40px;
    height: 40px;
    flex-basis: 40px;
  }
}
</style>
