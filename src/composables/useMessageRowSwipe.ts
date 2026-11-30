import { useEventListener, useMediaQuery } from '@vueuse/core';
import { inject, provide, ref, type InjectionKey } from 'vue';

export const SWIPE_ACTION_WIDTH = 64;
const REVEAL_THRESHOLD = 44;
const AXIS_THRESHOLD = 12;
const EDGE_MARGIN = 24;

export type MessageSwipeAction = 'delete' | 'snooze' | 'done' | 'read' | 'unread';
export interface MessageSwipeOptions {
  reveal: readonly MessageSwipeAction[];
  full?: MessageSwipeAction;
}

export function mailSwipeOptions(unread: boolean, canArchive: boolean, canDelete: boolean): MessageSwipeOptions {
  return {
    reveal: canDelete ? ['delete', unread ? 'read' : 'unread'] : [unread ? 'read' : 'unread'],
    full: canArchive ? 'done' : undefined,
  };
}

interface SwipePointer {
  id: number;
  key: string;
  row: HTMLElement;
  x: number;
  y: number;
  offset: number;
  width: number;
  revealWidth: number;
  commit?: () => void;
}

function targetRow(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>('[data-message-row-swipe]') : null;
}

const swipeContext: InjectionKey<ReturnType<typeof createMessageRowSwipe>> = Symbol('message-row-swipe');

export function provideMessageRowSwipe() {
  const swipe = createMessageRowSwipe();
  provide(swipeContext, swipe);
  return swipe;
}

export function useMessageRowSwipe() {
  return inject(swipeContext, null);
}

export function createMessageRowSwipe() {
  const compactTouch = useMediaQuery('(max-width: 639px) and (pointer: coarse)');
  const activeKey = ref<string>();
  const offset = ref(0);
  const dragging = ref(false);
  const armed = ref(false);
  let activeRow: HTMLElement | undefined;
  let pointer: SwipePointer | undefined;
  let suppressClickUntil = 0;

  function close() {
    activeKey.value = undefined;
    activeRow = undefined;
    pointer = undefined;
    offset.value = 0;
    dragging.value = false;
    armed.value = false;
  }

  useEventListener('pointerdown', (event: PointerEvent) => {
    suppressClickUntil = 0;
    if ((event.pointerType === 'touch' && !event.isPrimary)
      || (activeRow && targetRow(event.target) !== activeRow)) close();
  }, { capture: true });
  useEventListener('focusin', (event) => {
    if (activeRow && targetRow(event.target) !== activeRow) close();
  });
  useEventListener('blur', close);

  function pointerdown(event: PointerEvent, revealWidth: number, commit?: () => void) {
    if (event.pointerType !== 'touch' || !event.isPrimary
      || event.clientX < EDGE_MARGIN || event.clientX > window.innerWidth - EDGE_MARGIN) return;
    if (!(event.target instanceof Element)) return;

    const row = targetRow(event.target);
    const key = row?.dataset.messageRowSwipe;
    const item = event.target.closest('.msg-list__item');
    if (!row || row !== event.currentTarget || key === undefined || !item || targetRow(item) !== row) return;
    const control = event.target.closest('button, input, select, textarea, a, summary, [contenteditable], [data-message-control]');
    if (control && !control.classList.contains('msg-list__open')) return;

    pointer = { id: event.pointerId, key, row, x: event.clientX, y: event.clientY, offset: offset.value,
      width: row.clientWidth, revealWidth, commit };
  }

  function pointermove(event: PointerEvent) {
    if (!pointer || pointer.id !== event.pointerId) return;
    if (pointer.row.dataset.messageRowSwipe !== pointer.key) {
      close();
      return;
    }
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;

    if (!dragging.value) {
      if (Math.abs(dy) >= AXIS_THRESHOLD && Math.abs(dy) >= Math.abs(dx)) {
        pointer = undefined;
        return;
      }
      if (Math.abs(dx) < AXIS_THRESHOLD || Math.abs(dx) < Math.abs(dy) * 1.25) return;
      activeRow = pointer.row;
      activeKey.value = pointer.key;
      dragging.value = true;
    }

    // Measure commitment from the start of this drag, even on an already-open rail.
    const commitDistance = Math.min(320, Math.max(160, pointer.width * 0.6));
    armed.value = Boolean(pointer.commit) && -dx >= commitDistance;
    offset.value = Math.min(pointer.commit ? pointer.width : pointer.revealWidth, Math.max(0, pointer.offset - dx));
    if (event.cancelable) event.preventDefault();
  }

  function pointerup(event: PointerEvent) {
    if (!pointer || pointer.id !== event.pointerId) return;
    if (dragging.value) pointermove(event);
    const finished = pointer;
    pointer = undefined;
    if (!finished || !dragging.value) return;
    suppressClickUntil = Date.now() + 500;
    if (armed.value) {
      close();
      finished.commit?.();
    } else if (offset.value >= REVEAL_THRESHOLD) {
      dragging.value = false;
      offset.value = finished.revealWidth;
    } else close();
  }

  function pointercancel(event: PointerEvent) {
    if (pointer?.id === event.pointerId) close();
  }

  function onClick(event: MouseEvent) {
    if (event.detail > 0 && suppressClickUntil > Date.now()) {
      suppressClickUntil = 0;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const dismissesRail = activeRow && targetRow(event.target) === activeRow
      && event.target instanceof Element && !event.target.closest('[data-message-row-swipe-action]');
    if (!dismissesRail) return;
    close();
    if (event.detail > 0) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !activeRow) return;
    const open = activeRow.querySelector<HTMLButtonElement>('.msg-list__open');
    close();
    open?.focus({ preventScroll: true });
    event.preventDefault();
    event.stopPropagation();
  }

  return {
    compactTouch, activeKey, offset, dragging, armed, close, onClick, pointerdown,
    handlers: { pointermove, pointerup, pointercancel, keydown },
  };
}
