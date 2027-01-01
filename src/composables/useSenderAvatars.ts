import {
  computed, getCurrentInstance, inject, provide, ref, type InjectionKey,
} from 'vue';

import { SENDER_AVATAR_PROXY_URL } from '../defines';
import type { ContactListRow } from '../types';
import { addressKey } from '../utils/address-key';
import { renderableContactPhotoUri } from '../utils/contact-photo';
import { extractEmail, senderAvatarFor, type SenderAvatar } from '../utils/sender-avatar';

export interface SenderAvatars {
  senderAvatar: (fromText: string | null | undefined) => SenderAvatar;
  onAvatarError: (imageUrl: string) => void;
}

const SENDER_AVATARS: InjectionKey<SenderAvatars> = Symbol('sender-avatars');

/**
 * Prefers a contact's photo over the domain icon.
 *
 * One failure memory: once an image failed to load, no row sharing this
 * instance retries it. Owned by a list surface for its lifetime, so a
 * remounted list retries.
 */
export function createSenderAvatars(contacts: () => ContactListRow[] = () => []): SenderAvatars {
  const failedImages = ref<Set<string>>(new Set());
  const contactPhotos = computed(() => photosByAddress(contacts()));

  function senderAvatar(fromText: string | null | undefined): SenderAvatar {
    const avatar = senderAvatarFor(fromText, SENDER_AVATAR_PROXY_URL);
    const photo = contactPhotos.value.get(addressKey(extractEmail(fromText)))?.();
    const imageUrl = [photo, avatar.imageUrl].find((url) => url && !failedImages.value.has(url));
    return { ...avatar, imageUrl: imageUrl ?? '' };
  }

  function onAvatarError(imageUrl: string): void {
    if (!imageUrl || failedImages.value.has(imageUrl)) return;
    failedImages.value = new Set([...failedImages.value, imageUrl]);
  }

  return { senderAvatar, onAvatarError };
}

/** Photos are validated on first use, because decoding a large one is slow. */
function photosByAddress(contacts: ContactListRow[]): Map<string, () => string> {
  const photos = new Map<string, () => string>();
  for (const { email, emails, photo } of contacts) {
    if (!photo) continue;
    let uri: string | undefined;
    const photoUri = () => uri ??= renderableContactPhotoUri(photo);
    for (const address of emails ?? [email]) {
      const key = addressKey(address);
      if (key && !photos.has(key)) photos.set(key, photoUri);
    }
  }
  return photos;
}

/** Called by a list surface so every row it renders shares one memory. */
export function provideSenderAvatars(contacts?: () => ContactListRow[]): SenderAvatars {
  const avatars = createSenderAvatars(contacts);
  provide(SENDER_AVATARS, avatars);
  return avatars;
}

/** Rows join the enclosing list's memory, or get their own when none. */
export function useSenderAvatars(): SenderAvatars {
  const provided = getCurrentInstance() ? inject(SENDER_AVATARS, null) : null;
  return provided ?? createSenderAvatars();
}
