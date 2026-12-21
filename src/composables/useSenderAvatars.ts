import {
  computed, getCurrentInstance, inject, provide, ref, watch, type InjectionKey,
} from 'vue';

import { SENDER_AVATAR_PROXY_URL } from '../defines';
import { requestSenderPicture, senderPictureUrl, senderPicturesEnabled } from '../services/sender-pictures';
import type { ContactListRow, ContactPhoto } from '../types';
import { addressKey } from '../utils/address-key';
import { renderableContactPhotoUri } from '../utils/contact-photo';
import { extractEmail, senderAvatarFor, type SenderAvatar } from '../utils/sender-avatar';

interface FailedImages {
  has: (url: string) => boolean;
  add: (url: string) => void;
}

type ContactPhotoLookup = (email: string) => ContactPhoto | undefined;

const FAILED_IMAGES: InjectionKey<FailedImages> = Symbol('failed-sender-images');
const CONTACT_PHOTOS: InjectionKey<ContactPhotoLookup> = Symbol('contact-photos');

function createFailedImages(): FailedImages {
  const failed = ref<Set<string>>(new Set());
  return {
    has: (url) => failed.value.has(url),
    add: (url) => {
      if (url && !failed.value.has(url)) failed.value = new Set([...failed.value, url]);
    },
  };
}

/**
 * Called by a list surface so its rows share one failure memory: an
 * image that failed to load is not retried until the list remounts.
 */
export function provideSenderAvatars(): void {
  provide(FAILED_IMAGES, createFailedImages());
}

/** Called by the app root so every sender avatar can show a contact's photo. */
export function provideContactPhotos(contacts: () => ContactListRow[]): void {
  const photos = computed(() => {
    const byAddress = new Map<string, ContactPhoto>();
    for (const { email, emails, photo } of contacts()) {
      if (!photo) continue;
      for (const address of emails ?? [email]) {
        const key = addressKey(address);
        if (key && !byAddress.has(key)) byAddress.set(key, photo);
      }
    }
    return byAddress;
  });
  provide(CONTACT_PHOTOS, (email) => photos.value.get(addressKey(email)));
}

/**
 * A sender's avatar: the contact's photo, then a published picture of the
 * sender, then the domain icon, each falling back to the next and finally
 * to initials. A sender with a contact photo is never looked up.
 */
export function useSenderAvatar(fromText: () => string | null | undefined) {
  const injectable = getCurrentInstance() !== null;
  const failed = (injectable ? inject(FAILED_IMAGES, null) : null) ?? createFailedImages();
  const contactPhoto = injectable ? inject(CONTACT_PHOTOS, null) : null;

  const email = computed(() => extractEmail(fromText()));
  const contactImage = computed(() => email.value ? renderableContactPhotoUri(contactPhoto?.(email.value)) : '');
  const lookupEmail = computed(() => senderPicturesEnabled() && !contactImage.value ? email.value : '');
  watch(lookupEmail, (address) => { if (address) requestSenderPicture(address); }, { immediate: true });

  const avatar = computed<SenderAvatar>(() => {
    const base = senderAvatarFor(fromText(), SENDER_AVATAR_PROXY_URL);
    const picture = lookupEmail.value ? senderPictureUrl(lookupEmail.value) : '';
    // The domain icon waits for the lookup so an avatar does not change twice.
    const candidates = [contactImage.value, picture, picture === undefined ? '' : base.imageUrl];
    return { ...base, imageUrl: candidates.find((url) => url && !failed.has(url)) ?? '' };
  });

  return { avatar, onAvatarError: failed.add };
}
