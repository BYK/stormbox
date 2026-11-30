<script setup lang="ts">
import { ref } from 'vue';
import {
  Bug, Lightbulb, Menu, Moon, Settings, Sun,
} from '@lucide/vue';

import { BUG_REPORT_URL, FEEDBACK_URL } from '../defines';
import { OTHER_PRO_APPS } from '../constants/apps';
import { useMenuKeyboard } from '../composables/useMenuKeyboard';
import { closeContainingDropdown } from '../utils/dropdown';
import AppDropdown from './AppDropdown.vue';

// Compact-layout replacement for the top bar's action cluster and app
// drawer: below 640px those collapse into this single menu.
defineProps<{
  theme: 'dark' | 'light';
  themeToggleLabel: string;
  /** False while the theme follows the OS; the toggle item is dropped. */
  showThemeToggle: boolean;
}>();
const emit = defineEmits<{
  (event: 'toggle-theme'): void;
  (event: 'open-settings'): void;
}>();

const menuEl = ref<HTMLElement | null>(null);
const { onToggle, onKeydown } = useMenuKeyboard({ menuEl, itemSelector: '[role="menuitem"]' });

function onToggleTheme(event: MouseEvent) {
  closeContainingDropdown(event, true);
  emit('toggle-theme');
}

function onOpenSettings(event: MouseEvent) {
  closeContainingDropdown(event, true);
  emit('open-settings');
}
</script>

<template>
  <AppDropdown class="top-nav-menu" @toggle="onToggle">
    <summary class="quick-filter__action top-nav-menu__button" aria-haspopup="menu" aria-label="Open menu" title="Menu">
      <Menu :size="18" :stroke-width="1.75" aria-hidden="true" />
    </summary>
    <div ref="menuEl" class="top-nav-menu__popover" role="menu" aria-label="Main menu" @keydown="onKeydown">
      <a
        class="top-nav-menu__item"
        :href="BUG_REPORT_URL"
        target="_blank"
        rel="noopener noreferrer"
        role="menuitem"
        tabindex="-1"
        @click="closeContainingDropdown($event, true)"
      >
        <Bug :size="18" :stroke-width="1.75" aria-hidden="true" />
        <span>Report a bug</span>
      </a>
      <a
        class="top-nav-menu__item"
        :href="FEEDBACK_URL"
        target="_blank"
        rel="noopener noreferrer"
        role="menuitem"
        tabindex="-1"
        @click="closeContainingDropdown($event, true)"
      >
        <Lightbulb :size="18" :stroke-width="1.75" aria-hidden="true" />
        <span>Give feedback</span>
      </a>
      <button
        class="top-nav-menu__item"
        type="button"
        role="menuitem"
        data-settings-menuitem
        tabindex="-1"
        @click="onOpenSettings"
      >
        <Settings :size="18" :stroke-width="1.75" aria-hidden="true" />
        <span>Settings</span>
      </button>
      <button
        v-if="showThemeToggle"
        class="top-nav-menu__item"
        type="button"
        role="menuitem"
        tabindex="-1"
        @click="onToggleTheme"
      >
        <Sun v-if="theme === 'dark'" :size="18" :stroke-width="1.75" aria-hidden="true" />
        <Moon v-else :size="18" :stroke-width="1.75" aria-hidden="true" />
        <span>{{ themeToggleLabel }}</span>
      </button>
      <div class="top-nav-menu__divider" role="separator" />
      <a
        v-for="app in OTHER_PRO_APPS"
        :key="app.id"
        class="top-nav-menu__item"
        :href="app.href"
        target="_blank"
        rel="noopener noreferrer"
        role="menuitem"
        tabindex="-1"
        @click="closeContainingDropdown($event, true)"
      >
        <img :src="app.icon" class="top-nav-menu__app-icon" alt="" aria-hidden="true" />
        <span>{{ app.name }}</span>
      </a>
    </div>
  </AppDropdown>
</template>

<style scoped>
.top-nav-menu {
  position: relative;
}
.top-nav-menu__button {
  list-style: none;
  user-select: none;
}
.top-nav-menu__button::-webkit-details-marker {
  display: none;
}
.top-nav-menu[open] .top-nav-menu__button {
  background: var(--control-hover-bg);
  border-color: var(--control-hover-border);
}

/* The button sits beside the avatar at the right edge of the bar, so the
   popover opens leftward from it and stays inside the viewport. It hangs
   directly off the button so the two read as one control. */
.top-nav-menu__popover {
  position: absolute;
  z-index: 30;
  top: calc(100% + 2px);
  right: 0;
  min-width: 240px;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--top-nav-popover-bg, var(--panel));
  box-shadow: 0 16px 32px color-mix(in srgb, #000 32%, transparent);
}

.top-nav-menu__item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 40px;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  text-decoration: none;
}
.top-nav-menu__item:hover,
.top-nav-menu__item:focus-visible {
  background: var(--rowHover);
  outline: none;
}
.top-nav-menu__item svg {
  flex-shrink: 0;
  color: var(--muted);
}
.top-nav-menu__app-icon {
  display: block;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  flex-shrink: 0;
}
.top-nav-menu__divider {
  height: 1px;
  margin: 6px 4px;
  background: var(--border-soft);
}
</style>
