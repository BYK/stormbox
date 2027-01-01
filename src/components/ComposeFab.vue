<script setup lang="ts">
import { Plus } from '@lucide/vue';

withDefaults(
  defineProps<{
    disabled?: boolean;
    /** Sits above the minimized compose windows docked in the same corner. */
    aboveDock?: boolean;
  }>(),
  { disabled: false, aboveDock: false },
);
</script>

<template>
  <button
    class="compose-fab"
    :class="{ 'compose-fab--above-dock': aboveDock }"
    type="button"
    :disabled="disabled"
    aria-label="New Message"
    title="New Message"
  >
    <Plus :size="26" :stroke-width="2.25" aria-hidden="true" />
  </button>
</template>

<style scoped>
.compose-fab {
  position: absolute;
  right: max(16px, env(safe-area-inset-right));
  bottom: max(16px, env(safe-area-inset-bottom));
  /* Under the phone sidebar drawer (40) and the maximized reader (45). */
  z-index: 35;
  display: grid;
  place-items: center;
  width: var(--compose-fab-size);
  height: var(--compose-fab-size);
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  box-shadow: 0 4px 14px color-mix(in srgb, #000 34%, transparent);
  cursor: pointer;
}
.compose-fab:hover:not(:disabled) { filter: brightness(1.08); }
.compose-fab:active:not(:disabled) { filter: brightness(0.94); }
.compose-fab:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.compose-fab:disabled {
  cursor: default;
  opacity: 0.5;
}
.compose-fab--above-dock { bottom: 72px; }

@media (max-width: 639px) {
  .compose-fab { bottom: calc(var(--spaces-bar-height) + 16px); }
}
</style>
