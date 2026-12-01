// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { h, nextTick } from 'vue';

import ConversationReader, { type ConversationDisclosure, type ConversationReaderMessage } from '../../../src/components/ConversationReader.vue';

describe('ConversationReader', () => {
  it('keeps multiple readers open in chronological order and collapses them independently', async () => {
    const earlier = {
      key: 'imap:"First folder":4', sender: 'Ada', preview: 'Earlier [reply](https://example.org/reply) <img src="https://example.org/image"',
      timestamp: 1_700_000_000_000, unread: true,
    };
    const later = { key: 'jmap:9', sender: 'Grace', preview: 'Most recent reply', timestamp: 1_700_080_000_000 };
    const messages: ConversationReaderMessage[] = [later, earlier];
    const wrapper = mount(ConversationReader, {
      attachTo: document.body,
      props: { subject: 'Shared conversation', messages, activeKey: later.key, backLabel: 'Back to inbox' },
      slots: {
        actions: '<button type="button">Archive conversation</button>',
        default: ({ disclosure, messageKey }: { disclosure: ConversationDisclosure; messageKey: string }) => [
          h('button', {
            id: disclosure.triggerId, 'data-conversation-toggle': '',
            'aria-controls': disclosure.panelId, 'aria-expanded': 'true', onClick: disclosure.collapse,
          }, messageKey === earlier.key ? 'Ada' : 'Grace'),
          h('article', { 'data-test': 'message-detail' }, 'Message reader'),
        ],
      },
    });

    try {
      await nextTick();
      const list = wrapper.get('[aria-label="Messages in conversation"]');
      const toggles = () => list.findAll<HTMLButtonElement>('button[data-conversation-toggle]');
      const [first, second] = toggles();
      const reader = wrapper.get('[data-test="message-detail"]').element;
      const firstPanel = document.getElementById(first.attributes('aria-controls'));
      const secondPanel = document.getElementById(second.attributes('aria-controls'));

      expect(wrapper.get('h2').text()).toBe('Shared conversation');
      expect(first.text()).toContain('Ada');
      expect(first.text()).toContain('Earlier reply');
      expect(first.text()).not.toContain('https://example.org');
      expect(first.text()).toContain('unread');
      expect(second.text()).toBe('Grace');
      expect(first.attributes('aria-expanded')).toBe('false');
      expect(second.attributes('aria-expanded')).toBe('true');
      expect(secondPanel?.contains(reader)).toBe(true);

      first.element.focus();
      await first.trigger('click');
      expect(toggles().map((button) => button.attributes('aria-expanded'))).toEqual(['true', 'true']);
      expect(firstPanel?.querySelector('[data-test="message-detail"]')).toBeTruthy();
      expect(secondPanel?.contains(reader)).toBe(true);
      expect(document.activeElement).toBe(toggles()[0].element);

      second.element.focus();
      await second.trigger('click');
      expect(secondPanel?.contains(reader)).toBe(false);
      expect(toggles().map((button) => button.attributes('aria-expanded'))).toEqual(['true', 'false']);
      expect(document.activeElement).toBe(toggles()[1].element);

      await wrapper.get('button[aria-label="Back to inbox"]').trigger('click');
      expect(wrapper.emitted('back')).toEqual([[]]);
      expect(wrapper.get('header').text()).toContain('Archive conversation');
    } finally {
      wrapper.unmount();
    }
  });

  it('prunes removed readers and opens the new initial message in a detached mount', async () => {
    const earlier = { key: 'old', sender: 'Ada', timestamp: 1_700_000_000_000 };
    const later = { key: 'new', sender: 'Grace', timestamp: 1_700_080_000_000 };
    const wrapper = mount(ConversationReader, {
      props: { subject: 'Detached conversation', messages: [earlier, later], activeKey: later.key },
      slots: { default: '<article data-test="message-detail">Message reader</article>' },
    });

    try {
      await nextTick();
      const reader = wrapper.get('[data-test="message-detail"]').element;
      const activeReader = () => wrapper.get('.conversation-reader__message--expanded [data-test="message-detail"]').element;
      expect(wrapper.element.isConnected).toBe(false);
      expect(activeReader()).toBe(reader);

      await wrapper.setProps({ messages: [earlier], activeKey: earlier.key });
      expect(activeReader()).not.toBe(reader);

      await wrapper.setProps({ messages: [] });
      expect(wrapper.find('.conversation-reader__message').exists()).toBe(false);
      expect(wrapper.element.contains(reader)).toBe(false);

      await wrapper.setProps({ messages: [later], activeKey: later.key });
      expect(activeReader()).not.toBe(reader);
    } finally {
      wrapper.unmount();
    }
  });
});
