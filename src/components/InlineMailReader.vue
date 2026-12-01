<script setup lang="ts">
defineProps<{ conversation?: boolean }>();
</script>

<template>
  <section class="mail-inline-reader" :class="{ 'mail-inline-reader--conversation': conversation }"
    data-inline-mail-reader role="region" aria-label="Inline mail reader">
    <slot />
  </section>
</template>

<style scoped>
.mail-inline-reader {
  box-sizing: border-box;
  height: var(--inline-reader-height, 65cqh);
  min-width: 0;
  overflow: hidden;
  background: var(--panel);
  border-block-end: 1px solid var(--border);
}
.mail-inline-reader--conversation { height: auto; }
</style>
