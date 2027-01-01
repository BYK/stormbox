<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { Bell, Check, CircleAlert, X } from '@lucide/vue';
import { useEventListener } from '@vueuse/core';

import { COMPOSE_STATE } from '../constants/states';
import { getRepositoryAsync } from '../composables/useRepository';
import { TABLE_FAMILIES } from '../db/protocol';
import { useAuthStore } from '../stores/auth-store';
import { useMailActionFeedbackStore } from '../stores/mail-action-feedback-store';
import { useMailStore } from '../stores/mail-store';
import {
  COMPOSE_PRESENTATION,
  sessionLabel,
  useComposeStore,
} from '../stores/compose-store';
import { useContactsStore } from '../stores/contacts-store';
import AppDropdown from './AppDropdown.vue';

interface ToastAction {
  label: string;
  /** Accessible name; says which message the action is for when several toasts show. */
  name: string;
  run: () => void;
}

interface ToastDismiss {
  name: string;
  run: () => void;
}

interface ToastEntry {
  key: string;
  message: string;
  kind: 'error' | 'success' | 'progress';
  /** Set on the entries that stand in for a compose session while it is off screen (CS-1.16). */
  sessionId?: string;
  action?: ToastAction;
  /** Null for an entry that resolves on its own and offers no dismiss. */
  dismiss: ToastDismiss | null;
}

function plainDismiss(run: () => void): ToastDismiss {
  return { name: 'Dismiss', run };
}

const mailStore = useMailStore();
const composeStore = useComposeStore();
const contactsStore = useContactsStore();
const mailActions = useMailActionFeedbackStore();
const authStore = useAuthStore();
useEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.repeat || event.shiftKey || event.altKey
      || (!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'z') return;
  const target = event.composedPath()[0];
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return;
  const id = mailActions.latestUndo();
  if (id === undefined) return;
  event.preventDefault();
  void mailActions.run(id);
});
watch(() => authStore.accountId, async (ownerId, previous, onCleanup) => {
  if (previous != null && ownerId !== previous) mailActions.$reset();
  if (ownerId == null) return;
  let active = true;
  let unsubscribe: (() => void) | undefined;
  onCleanup(() => {
    active = false;
    unsubscribe?.();
  });

  try {
    const repo = await getRepositoryAsync();
    if (!active || typeof repo.getAttentionImapActionFailures !== 'function') return;
    const shown = new Map<number, { updatedAt: number; canRetry: boolean; toast: number }>();
    let sequence = 0;
    async function refreshFailures() {
      const request = ++sequence;
      const failures = await repo.getAttentionImapActionFailures(ownerId);
      if (!active || request !== sequence) return;
      for (const failure of failures) {
        const previousFailure = shown.get(failure.id);
        if (previousFailure && previousFailure.updatedAt >= failure.updatedAt) {
          if (previousFailure.canRetry && !failure.canRetry) {
            mailActions.dismiss(previousFailure.toast);
            previousFailure.canRetry = false;
          }
          continue;
        }
        if (previousFailure) mailActions.dismiss(previousFailure.toast);
        const toast = mailActions.showFailure(failure.message, failure.canRetry ? async () => {
          try {
            await repo.retryAttentionImapAction(ownerId, failure.id);
          } catch (cause) {
            const current = (await repo.getAttentionImapActionFailures(ownerId)).find(({ id }) => id === failure.id);
            if (current?.canRetry) throw cause;
          }
        } : undefined);
        shown.set(failure.id, { updatedAt: failure.updatedAt, canRetry: failure.canRetry, toast });
      }
    }
    unsubscribe = repo.subscribe((tables) => {
      if (tables.includes(TABLE_FAMILIES.ATTENTION)) void refreshFailures().catch(() => {});
    });
    await refreshFailures();
  } catch {
    // Existing notices still render when the local mail cache is unavailable.
  }
}, { immediate: true });

// Compose errors are already surfaced inline in the dialog while it
// is open; they only need a global toast when compose has closed
// without the user reading the inline message.
const entries = computed<ToastEntry[]>(() => {
  const out: ToastEntry[] = [];
  for (const entry of mailActions.entries) {
    out.push({
      key: `mail-action:${entry.id}`,
      message: entry.message,
      kind: entry.kind,
      action: entry.action ? {
        label: entry.action,
        name: `${entry.action} ${entry.message}`,
        run: () => { void mailActions.run(entry.id); },
      } : undefined,
      dismiss: plainDismiss(() => mailActions.dismiss(entry.id)),
    });
  }
  if (mailStore.error) {
    out.push({
      key: 'mail',
      message: mailStore.error,
      kind: 'error',
      dismiss: plainDismiss(() => { mailStore.error = null; }),
    });
  }
  if (mailStore.notice) {
    out.push({
      key: 'mail-notice',
      message: mailStore.notice,
      kind: 'success',
      dismiss: plainDismiss(() => { mailStore.notice = null; }),
    });
  }
  // One entry per session whose send has taken it off screen: progress
  // while the send is in flight, then — when the session had to dock
  // because another composer was expanded — the failure with Open. The
  // entry keeps its key across the two so the same toast changes state.
  for (const session of composeStore.sessions) {
    const label = sessionLabel(session);
    if (session.presentation === COMPOSE_PRESENTATION.HIDDEN
        && session.status === COMPOSE_STATE.SENDING) {
      out.push({
        key: `compose-send:${session.id}`,
        sessionId: session.id,
        kind: 'progress',
        message: `${session.sendingScheduledAt ? 'Scheduling' : 'Sending'} “${label}”…`,
        dismiss: null,
      });
    } else if (session.dockedSendFailure) {
      out.push({
        key: `compose-send:${session.id}`,
        sessionId: session.id,
        kind: 'error',
        message: `Couldn’t send “${label}”.`,
        action: {
          label: 'Open',
          name: `Open “${label}”`,
          run: () => { composeStore.restore(session.id); },
        },
        dismiss: {
          name: `Dismiss the send failure of “${label}”`,
          run: () => { composeStore.dismissSendFailureNotice(session.id); },
        },
      });
    }
  }
  if (!composeStore.isOpen && composeStore.error) {
    out.push({
      key: 'compose',
      message: composeStore.error,
      kind: 'error',
      dismiss: plainDismiss(() => { composeStore.error = null; }),
    });
  }
  if (composeStore.notice) {
    out.push({
      key: 'compose-notice',
      message: composeStore.notice,
      kind: 'success',
      dismiss: plainDismiss(() => { composeStore.clearNotice(); }),
    });
  }
  if (contactsStore.error) {
    out.push({
      key: 'contacts',
      message: contactsStore.error,
      kind: 'error',
      dismiss: plainDismiss(() => { contactsStore.error = null; }),
    });
  }
  return out;
});
const recent = computed(() => [...entries.value].reverse());
const featured = computed(() => recent.value.find(({ action }) => action?.label === 'Undo')
  ?? recent.value.find(({ kind }) => kind === 'error') ?? recent.value[0]);
const older = computed(() => recent.value.filter((entry) => entry !== featured.value));
const activity = ref<InstanceType<typeof AppDropdown> | null>(null);

function useActivityControl(run: () => void) {
  const details = activity.value?.$el as HTMLDetailsElement | undefined;
  const focus = document.activeElement;
  run();
  void nextTick(() => {
    if (focus?.isConnected || document.activeElement !== document.body) return;
    const summary = details?.isConnected ? details.querySelector('summary') : null;
    (summary ?? document.querySelector<HTMLElement>('.store-error-toast__action'))?.focus({ preventScroll: true });
  });
}
</script>

<template>
  <div v-if="featured" class="store-error-toast">
    <div class="store-error-toast__item" :class="`store-error-toast__item--${featured.kind}`" :data-session-id="featured.sessionId"
      :aria-busy="featured.kind === 'progress' ? 'true' : undefined">
      <component v-if="featured.kind !== 'progress'" :is="featured.kind === 'error' ? CircleAlert : Check"
        class="store-error-toast__icon" :class="{ 'store-error-toast__icon--error': featured.kind === 'error' }"
        :size="17" aria-hidden="true" />
      <span class="store-error-toast__message" role="status" :title="featured.message">{{ featured.message }}</span>
      <button v-if="featured.action" class="store-error-toast__action" type="button"
        :aria-label="featured.action.name" @click="featured.action.run()">{{ featured.action.label }}</button>
      <AppDropdown v-if="older.length || featured.message.length > 100" ref="activity" class="store-error-toast__activity">
        <summary class="store-error-toast__activity-trigger" aria-label="Recent activity" title="Recent activity">
          <Bell :size="16" aria-hidden="true" />
          <span v-if="older.length" aria-hidden="true">{{ older.length }}</span>
        </summary>
        <section class="app-dropdown__menu store-error-toast__history" aria-label="Recent activity">
          <h2>Recent activity</h2>
          <ul>
            <li v-for="entry in [featured, ...older]" :key="entry.key" :data-session-id="entry !== featured ? entry.sessionId : undefined">
              <span class="store-error-toast__history-message">{{ entry.message }}</span>
              <button v-if="entry !== featured && entry.action" class="store-error-toast__action" type="button"
                :aria-label="entry.action.name" @click="useActivityControl(entry.action.run)">{{ entry.action.label }}</button>
              <button v-if="entry !== featured && entry.dismiss" class="store-error-toast__dismiss" type="button"
                :aria-label="entry.dismiss.name" title="Dismiss" @click="useActivityControl(entry.dismiss.run)">
                <X :size="16" aria-hidden="true" />
              </button>
            </li>
          </ul>
        </section>
      </AppDropdown>
      <button v-if="featured.dismiss" class="store-error-toast__dismiss" type="button"
        :aria-label="featured.dismiss.name" title="Dismiss" @click="featured.dismiss.run()">
        <X :size="16" aria-hidden="true" />
      </button>
      <span v-if="featured.kind === 'progress'" class="store-error-toast__progress" aria-hidden="true" />
    </div>
  </div>
</template>

<style scoped>
.store-error-toast {
  position: fixed;
  z-index: 140;
  inset-inline: 16px;
  bottom: 16px;
  display: grid;
  justify-items: center;
  pointer-events: none;
}

.store-error-toast__item {
  position: relative;
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  width: min(410px, 100%);
  padding: 6px 8px 6px 12px;
  border: 1px solid var(--control-border);
  border-radius: 12px;
  background: var(--panel);
  color: var(--text);
  box-shadow: 0 10px 30px color-mix(in srgb, #000 24%, transparent);
  font-size: 13px;
  line-height: 1.4;
}

.store-error-toast__icon { flex: none; color: var(--accent); }
.store-error-toast__icon--error { color: var(--error-fg); }
.store-error-toast__message {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.store-error-toast__action,
.store-error-toast__dismiss,
.store-error-toast__activity-trigger {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  cursor: pointer;
}
.store-error-toast__action { padding-inline: 8px; color: var(--accent); font-weight: 650; }
.store-error-toast__dismiss { width: 34px; padding: 0; }
.store-error-toast__activity-trigger { gap: 4px; padding-inline: 6px; list-style: none; }
.store-error-toast__activity-trigger::-webkit-details-marker { display: none; }
:is(.store-error-toast__action, .store-error-toast__dismiss, .store-error-toast__activity-trigger):hover {
  background: var(--control-hover-bg);
}
:is(.store-error-toast__action, .store-error-toast__dismiss, .store-error-toast__activity-trigger):focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.store-error-toast__history {
  inset: auto 0 calc(100% + 8px) auto;
  width: 100%;
  max-height: min(42dvh, 320px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 0;
  white-space: normal;
}
.store-error-toast__activity { position: static; }
.store-error-toast__history h2 {
  position: sticky;
  top: 0;
  margin: 0;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
  font-size: 13px;
}
.store-error-toast__history ul { margin: 0; padding: 0; list-style: none; }
.store-error-toast__history li { display: flex; align-items: center; gap: 4px; padding: 4px 8px 4px 12px; }
.store-error-toast__history li + li { border-top: 1px solid var(--border-soft); }
.store-error-toast__history-message { flex: 1; overflow-wrap: anywhere; }

@media (max-width: 639px) {
  .store-error-toast { bottom: calc(66px + env(safe-area-inset-bottom) + var(--toast-lift, 0px)); }
}
@media (pointer: coarse) {
  :is(.store-error-toast__action, .store-error-toast__dismiss, .store-error-toast__activity-trigger) { min-height: 44px; }
  .store-error-toast__dismiss { width: 44px; }
}
.store-error-toast__progress {
  position: absolute;
  inset: 0 0 auto 0;
  height: 2px;
  overflow: hidden;
  border-radius: inherit;
  background: color-mix(in srgb, var(--accent, #1373d9) 25%, transparent);
}
.store-error-toast__progress::after {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 38%;
  background: var(--accent, #1373d9);
  animation: store-error-toast-sweep 1.4s ease-in-out infinite;
}

@keyframes store-error-toast-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(270%); }
}

@media (prefers-reduced-motion: reduce) {
  .store-error-toast__progress::after {
    width: 100%;
    animation: none;
  }
}
</style>
