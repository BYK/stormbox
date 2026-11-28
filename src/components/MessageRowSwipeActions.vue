<script setup lang="ts">
import { Check, Clock, Mail, MailOpen, Trash2 } from '@lucide/vue';
import { SWIPE_ACTION_WIDTH, type MessageSwipeAction } from '../composables/useMessageRowSwipe';

defineProps<{ fullAction?: MessageSwipeAction; revealActions: readonly MessageSwipeAction[]; dragging: boolean }>();
const emit = defineEmits<{ action: [action: MessageSwipeAction] }>();
const actions = {
  delete: { icon: Trash2, label: 'Delete', name: 'Delete' },
  snooze: { icon: Clock, label: 'Snooze', name: 'Snooze' },
  done: { icon: Check, label: 'Done', name: 'Mark as read and archive' },
  read: { icon: MailOpen, label: 'Read', name: 'Mark as read' },
  unread: { icon: Mail, label: 'Unread', name: 'Mark as unread' },
} satisfies Record<MessageSwipeAction, { icon: typeof Check; label: string; name: string }>;
</script>

<template>
  <div
    class="msg-list__swipe-actions"
    :class="{ 'msg-list__swipe-actions--armed': fullAction }"
    :style="{ '--swipe-button-width': `${SWIPE_ACTION_WIDTH}px` }"
    :aria-hidden="dragging ? true : undefined"
  >
    <span v-if="fullAction" class="msg-list__swipe-commit">
      <component :is="actions[fullAction].icon" :size="19" aria-hidden="true" /> {{ actions[fullAction].label }}
    </span>
    <template v-else>
      <button v-for="action in revealActions" :key="action" type="button" data-message-control data-message-row-swipe-action :disabled="dragging"
        :aria-label="actions[action].name" :class="{ 'msg-list__swipe-delete': action === 'delete' }" @click="emit('action', action)">
        <component :is="actions[action].icon" :size="18" aria-hidden="true" /> {{ actions[action].label }}
      </button>
    </template>
  </div>
</template>

<style scoped>
.msg-list__swipe-actions {
  position: absolute;
  inset: var(--swipe-card-inset, 0) 0 0;
  display: flex;
  justify-content: flex-end;
  background: var(--panel2);
  pointer-events: none;
}
.msg-list__swipe-actions button {
  display: grid;
  width: var(--swipe-button-width);
  align-content: center;
  justify-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: var(--control-hover-bg);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.msg-list__swipe-actions button:not(:disabled) {
  pointer-events: auto;
  cursor: pointer;
}
.msg-list__swipe-actions button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.msg-list__swipe-actions button:disabled { color: var(--muted); }
.msg-list__swipe-actions .msg-list__swipe-delete { background: var(--error-bg); }
.msg-list__swipe-delete:not(:disabled) { color: var(--error-fg); }
.msg-list__swipe-actions--armed { background: color-mix(in srgb, var(--accent) 24%, var(--panel)); }
.msg-list__swipe-commit { display: flex; align-items: center; gap: 6px; padding: 0 14px; }
</style>
