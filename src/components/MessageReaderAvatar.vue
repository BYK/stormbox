<script setup lang="ts">
import { computed } from 'vue';

import { useSenderAvatars } from '../composables/useSenderAvatars';

const props = defineProps<{ sender: string | null | undefined }>();
const { senderAvatar, onAvatarError } = useSenderAvatars();
const avatar = computed(() => senderAvatar(props.sender));
</script>

<template>
  <span class="message-reader-avatar" :style="avatar.style" aria-hidden="true">
    <span>{{ avatar.initials }}</span>
    <img v-if="avatar.imageUrl" :src="avatar.imageUrl" alt="" loading="lazy" decoding="async"
      referrerpolicy="no-referrer" @error="onAvatarError(sender)" />
  </span>
</template>

<style scoped>
.message-reader-avatar {
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  overflow: hidden;
  border-radius: 50%;
  color: white;
  font-size: 12px;
  font-weight: 650;
}
.message-reader-avatar img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
</style>
