// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';

vi.mock('../../../src/defines', () => ({
  SENDER_AVATAR_PROXY_URL: 'https://avatars.example/proxy',
}));

import {
  createSenderAvatars,
  provideSenderAvatars,
  useSenderAvatars,
  type SenderAvatars,
} from '../../../src/composables/useSenderAvatars';
import type { ContactListRow } from '../../../src/types';

const FROM = 'Ann <ann@corp.example>';
const PHOTO = 'data:image/png;base64,iVBORw0KGgo=';

function contact(fields: Partial<ContactListRow> = {}): ContactListRow {
  return {
    id: 1, remote_id: 'c1', addressbook_ids: [1], display_name: 'Ann', email: 'ann@corp.example',
    photo: { mapKey: 'p', uri: PHOTO, blobId: null, mediaType: 'image/png', pref: null },
    ...fields,
  };
}

describe('useSenderAvatars', () => {
  it('stops retrying a domain once one of its avatars failed to load', () => {
    const { senderAvatar, onAvatarError } = useSenderAvatars();
    expect(senderAvatar(FROM).imageUrl).not.toBe('');

    onAvatarError(senderAvatar(FROM).imageUrl);

    expect(senderAvatar(FROM).imageUrl).toBe('');
    expect(senderAvatar('Bob <bob@corp.example>').imageUrl).toBe('');
    expect(senderAvatar('Cy <cy@other.example>').imageUrl).not.toBe('');
  });

  it('keeps the failure memory per list, so a remounted list retries', () => {
    // MessageList forgot failed domains whenever it unmounted (mail →
    // contacts → mail); the shared composable must keep that behaviour
    // rather than turning it into a process-wide singleton.
    const first = useSenderAvatars();
    first.onAvatarError(first.senderAvatar(FROM).imageUrl);
    expect(first.senderAvatar(FROM).imageUrl).toBe('');

    const second = useSenderAvatars();
    expect(second.senderAvatar(FROM).imageUrl).not.toBe('');
  });

  it('rows inside one list share the list\'s memory', () => {
    const rows: SenderAvatars[] = [];
    const Row = defineComponent({
      setup() {
        rows.push(useSenderAvatars());
        return () => h('li');
      },
    });
    const List = defineComponent({
      setup() {
        provideSenderAvatars();
        return () => h('ul', [h(Row), h(Row)]);
      },
    });
    const wrapper = mount(List);

    rows[0].onAvatarError(rows[0].senderAvatar(FROM).imageUrl);
    expect(rows[1].senderAvatar(FROM).imageUrl).toBe('');
    wrapper.unmount();

    // A fresh list starts clean.
    rows.length = 0;
    const again = mount(List);
    expect(rows[0].senderAvatar(FROM).imageUrl).not.toBe('');
    again.unmount();
  });

  it('prefers a contact photo for any address on the card', () => {
    const contacts = ref([contact({ email: 'ann@home.example', emails: ['ann@home.example', 'Ann@Corp.example'] })]);
    const { senderAvatar } = createSenderAvatars(() => contacts.value);
    expect(senderAvatar(FROM).imageUrl).toBe(PHOTO);
    expect(senderAvatar('Bob <bob@corp.example>').imageUrl).toContain('/corp.example');

    contacts.value = [contact({ photo: null })];
    expect(senderAvatar(FROM).imageUrl).toContain('/corp.example');
  });

  it('falls back to the domain icon when a contact photo fails to load', () => {
    const { senderAvatar, onAvatarError } = createSenderAvatars(() => [contact()]);
    onAvatarError(senderAvatar(FROM).imageUrl);
    expect(senderAvatar(FROM).imageUrl).toContain('/corp.example');
    expect(senderAvatar('Bob <bob@corp.example>').imageUrl).toContain('/corp.example');
  });

  it('never uses a remote contact photo address', () => {
    const photo = { mapKey: 'p', uri: 'https://tracker.example/a.png', blobId: null, mediaType: 'image/png', pref: null };
    const { senderAvatar } = createSenderAvatars(() => [contact({ photo })]);
    expect(senderAvatar(FROM).imageUrl).toContain('/corp.example');
  });
});
