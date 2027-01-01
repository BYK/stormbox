// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, shallowReactive } from 'vue';

const lookup = vi.hoisted(() => ({
  enabled: false,
  pictures: null as unknown as Map<string, string>,
  request: vi.fn(),
}));

vi.mock('../../../src/defines', () => ({
  SENDER_AVATAR_PROXY_URL: 'https://avatars.example/proxy',
}));
vi.mock('../../../src/services/sender-pictures', () => ({
  senderPicturesEnabled: () => lookup.enabled,
  senderPictureUrl: (email: string) => lookup.pictures.get(email),
  requestSenderPicture: lookup.request,
}));

import {
  provideContactPhotos,
  provideSenderAvatars,
  useSenderAvatar,
} from '../../../src/composables/useSenderAvatars';
import type { ContactListRow } from '../../../src/types';

const FROM = 'Ann <ann@corp.example>';
const DOMAIN_ICON = 'https://avatars.example/proxy/corp.example?v=3';
const PHOTO = 'data:image/png;base64,iVBORw0KGgo=';

function contact(fields: Partial<ContactListRow>): ContactListRow {
  return {
    id: 1, remote_id: 'c1', addressbook_ids: [1], display_name: 'Ann', email: 'ann@corp.example',
    photo: { mapKey: 'p', uri: PHOTO, blobId: null, mediaType: 'image/png', pref: null },
    ...fields,
  };
}

beforeEach(() => {
  lookup.enabled = false;
  lookup.pictures = shallowReactive(new Map());
  lookup.request.mockReset();
});

describe('useSenderAvatar', () => {
  it('stops retrying a domain once one of its icons failed to load', () => {
    const rows: ReturnType<typeof useSenderAvatar>[] = [];
    const Row = defineComponent({
      props: { from: { type: String, required: true } },
      setup(props) {
        rows.push(useSenderAvatar(() => props.from));
        return () => h('li');
      },
    });
    const List = defineComponent({
      setup() {
        provideSenderAvatars();
        return () => h('ul', [FROM, 'Bob <bob@corp.example>', 'Cy <cy@other.example>'].map((from) => h(Row, { from })));
      },
    });
    const wrapper = mount(List);

    rows[0].onAvatarError(rows[0].avatar.value.imageUrl);
    expect(rows.map(({ avatar }) => Boolean(avatar.value.imageUrl))).toEqual([false, false, true]);
    wrapper.unmount();

    // A fresh list starts clean.
    rows.length = 0;
    const again = mount(List);
    expect(rows[0].avatar.value.imageUrl).toBe(DOMAIN_ICON);
    again.unmount();
  });

  it('keeps the failure memory of separate surfaces apart', () => {
    const first = useSenderAvatar(() => FROM);
    first.onAvatarError(first.avatar.value.imageUrl);
    expect(first.avatar.value.imageUrl).toBe('');
    expect(useSenderAvatar(() => FROM).avatar.value.imageUrl).toBe(DOMAIN_ICON);
  });

  it('makes no lookup where the deployment has no paired relay', () => {
    expect(useSenderAvatar(() => FROM).avatar.value.imageUrl).toBe(DOMAIN_ICON);
    expect(lookup.request).not.toHaveBeenCalled();
  });

  it('waits for the lookup, then falls back one image at a time', () => {
    lookup.enabled = true;
    const { avatar, onAvatarError } = useSenderAvatar(() => FROM);
    expect(lookup.request).toHaveBeenCalledWith('ann@corp.example');
    expect(avatar.value.imageUrl).toBe('');

    lookup.pictures.set('ann@corp.example', 'blob:ann');
    expect(avatar.value.imageUrl).toBe('blob:ann');
    onAvatarError('blob:ann');
    // Every row of the same sender reports the same failed image.
    onAvatarError('blob:ann');
    expect(avatar.value.imageUrl).toBe(DOMAIN_ICON);

    lookup.pictures.set('ann@corp.example', '');
    expect(avatar.value.imageUrl).toBe(DOMAIN_ICON);
  });

  it('prefers a contact photo for any of the card\'s addresses and looks nothing up', async () => {
    lookup.enabled = true;
    const contacts = ref([contact({ email: 'ann@home.example', emails: ['ann@home.example', 'Ann@Corp.example'] })]);
    let row!: ReturnType<typeof useSenderAvatar>;
    const Row = defineComponent({ setup() { row = useSenderAvatar(() => FROM); return () => h('li'); } });
    const App = defineComponent({
      setup() { provideContactPhotos(() => contacts.value); return () => h(Row); },
    });
    const wrapper = mount(App);
    expect(row.avatar.value.imageUrl).toBe(PHOTO);
    expect(lookup.request).not.toHaveBeenCalled();

    contacts.value = [contact({ photo: null })];
    await nextTick();
    expect(lookup.request).toHaveBeenCalledWith('ann@corp.example');
    wrapper.unmount();
  });

  it('ignores a remote contact photo address', () => {
    let row!: ReturnType<typeof useSenderAvatar>;
    const Row = defineComponent({ setup() { row = useSenderAvatar(() => FROM); return () => h('li'); } });
    const App = defineComponent({
      setup() {
        provideContactPhotos(() => [contact({
          photo: { mapKey: 'p', uri: 'https://tracker.example/a.png', blobId: null, mediaType: 'image/png', pref: null },
        })]);
        return () => h(Row);
      },
    });
    mount(App);
    expect(row.avatar.value.imageUrl).toBe(DOMAIN_ICON);
  });
});
