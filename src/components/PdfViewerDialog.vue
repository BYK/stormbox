<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { X } from '@lucide/vue';

import { useModalFocus } from '../composables/useModalFocus';
import { DOWNLOAD_URL_REVOKE_DELAY_MS, savableBlob } from '../utils/attachment-presentation';
import { pdfErrorMessage } from '../utils/pdf-errors';
import AppIconButton from './AppIconButton.vue';

const props = defineProps<{
  blob: Blob;
  name: string;
}>();
const emit = defineEmits<{ close: [] }>();

const dialogEl = ref<HTMLElement | null>(null);
const pagesEl = ref<HTMLElement | null>(null);
const status = ref('Opening PDF…');
const failed = ref(false);
const downloadUrl = URL.createObjectURL(savableBlob(props.blob, props.name));
let release: (() => void) | null = null;
let unmounted = false;
let historyState = '';

useModalFocus(dialogEl, { containTab: true });

// The Back button or gesture closes the viewer. Its history entry copies the
// reader's, so the app's own navigation must not see it being popped.
function onPopState(event: PopStateEvent): void {
  event.stopImmediatePropagation();
  window.removeEventListener('popstate', onPopState, true);
  if (!unmounted) emit('close');
}

/** False once the app has navigated on from the viewer's entry. */
function atOwnHistoryEntry(): boolean {
  return JSON.stringify(history.state) === historyState;
}

function close(): void {
  if (atOwnHistoryEntry()) history.back();
  else emit('close');
}

onMounted(async () => {
  history.pushState({ ...history.state, stormboxPdfViewer: true }, '');
  historyState = JSON.stringify(history.state);
  window.addEventListener('popstate', onPopState, true);
  try {
    const { showPdfPages } = await import('../pdf-pages');
    if (unmounted) return;
    const stop = await showPdfPages(pagesEl.value!, props.blob);
    if (unmounted) stop();
    else release = stop;
    status.value = '';
  } catch (error) {
    failed.value = true;
    status.value = pdfErrorMessage(error);
  }
});

onBeforeUnmount(() => {
  unmounted = true;
  release?.();
  setTimeout(() => URL.revokeObjectURL(downloadUrl), DOWNLOAD_URL_REVOKE_DELAY_MS);
  if (atOwnHistoryEntry()) history.back();
  else window.removeEventListener('popstate', onPopState, true);
});
</script>

<template>
  <Teleport to="body">
    <div
      ref="dialogEl"
      class="pdf-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="name"
      tabindex="-1"
      @keydown.esc.stop.prevent="close"
    >
      <header class="pdf-dialog__toolbar">
        <AppIconButton class="pdf-dialog__close" title="Close PDF" aria-label="Close PDF" @click="close">
          <X :size="20" :stroke-width="1.75" aria-hidden="true" />
        </AppIconButton>
        <h2>{{ name }}</h2>
        <a class="pdf-dialog__download" :href="downloadUrl" :download="name">Download</a>
      </header>
      <p v-if="status" class="pdf-dialog__status" :role="failed ? 'alert' : 'status'">{{ status }}</p>
      <div v-show="!failed" ref="pagesEl" class="pdf-dialog__pages" />
    </div>
  </Teleport>
</template>

<style scoped>
.pdf-dialog {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  flex-direction: column;
  padding-bottom: env(safe-area-inset-bottom);
  background: #1f2023;
  color: #f4f4f5;
  outline: none;
}

.pdf-dialog__toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  padding-top: max(6px, env(safe-area-inset-top));
  border-bottom: 1px solid #3f4046;
}

.pdf-dialog__toolbar h2 {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  font-size: 15px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pdf-dialog__toolbar .pdf-dialog__close {
  width: 40px;
  height: 40px;
  flex-basis: 40px;
  color: inherit;
}

.pdf-dialog__toolbar .pdf-dialog__close:hover {
  background: #3f4046;
  color: inherit;
}

.pdf-dialog__download {
  flex: 0 0 auto;
  padding: 11px 14px;
  border-radius: 8px;
  background: #1373d9;
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
}

.pdf-dialog__download:focus-visible {
  outline: 2px solid #fff;
  outline-offset: -4px;
}

.pdf-dialog__status {
  position: absolute;
  top: 50%;
  right: 0;
  left: 0;
  margin: 0;
  padding: 16px;
  text-align: center;
}

.pdf-dialog__pages {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
}
</style>
