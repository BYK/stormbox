// @vitest-environment happy-dom

/** Message list rows show the photo of the contact they came from. */

import { beforeEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, nextTick } from 'vue';

vi.mock('../../../src/services/auth', () => ({
  initOidc: async () => null,
  getOidc: () => null,
}));

vi.mock('@tanstack/vue-virtual', () => ({
  useVirtualizer: (optionsRef) => computed(() => ({
    getTotalSize: () => Number(optionsRef.value.count ?? 0) * 64,
    getVirtualItems: () => Array.from({ length: Number(optionsRef.value.count ?? 0) }, (_, index) => ({
      index, key: index, start: index * 64, size: 64,
    })),
    scrollToIndex: () => {},
    measure: () => {},
  })),
}));

import MessageList from '../../../src/components/MessageList.vue';
import { useContactsStore } from '../../../src/stores/contacts-store';
import { useMailStore } from '../../../src/stores/mail-store';

const PHOTO = 'data:image/png;base64,iVBORw0KGgo=';

beforeEach(() => {
  setActivePinia(createPinia());
});

it('follows the contacts store and falls back when the photo is removed', async () => {
  const mailStore = useMailStore();
  mailStore.folders = [{ id: 1, account_id: 1, remote_id: 'mb-1', name: 'Inbox', role: 'inbox', is_deleted: 0 }] as any;
  mailStore.currentFolderId = 1;
  mailStore.messages = ['Alice <alice@example.com>', 'Bob <bob@example.com>'].map((from, index) => ({
    id: index + 1, remote_id: `e-${index}`, from_text: from, to_text: 'me@example.com', subject: 'Hi',
    received_at: 1_700_000_000_000, is_seen: 1, is_flagged: 0, has_attachment: 0,
  })) as any;
  mailStore.totalForFolder = 2;
  const wrapper = mount(MessageList);
  await nextTick();
  const images = () => wrapper.findAll('.msg-list__avatar').map((avatar) => avatar.find('img').exists()
    ? avatar.find('img').attributes('src') : '');
  expect(images()).toEqual(['', '']);

  const contact = { id: 1, remote_id: 'c1', addressbook_ids: [1], display_name: 'Alice', email: 'alice@example.com' };
  const contactsStore = useContactsStore();
  contactsStore.contacts = [{
    ...contact, photo: { mapKey: 'p', uri: PHOTO, blobId: null, mediaType: 'image/png', pref: null },
  }];
  await nextTick();
  expect(images()).toEqual([PHOTO, '']);

  contactsStore.contacts = [{ ...contact, photo: null }];
  await nextTick();
  expect(images()).toEqual(['', '']);
  wrapper.unmount();
});
