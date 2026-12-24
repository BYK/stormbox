import { describe, expect, it } from 'vitest';

import { assetLinks, pwabuilderRequest } from '../../../scripts/packaging.mjs';

const fingerprint = Array(32).fill('AB').join(':');
const settings = {
  APP_ORIGIN: 'https://webmail.example.com/',
  ANDROID_PACKAGE_ID: 'com.example.stormbox',
  WINDOWS_PACKAGE_ID: 'Example.Stormbox',
  WINDOWS_PUBLISHER_NAME: 'Example "Mail"',
  WINDOWS_PUBLISHER_ID: 'CN=Example',
};

describe('PWABuilder requests', () => {
  it('fills in the Android template', () => {
    expect(pwabuilderRequest('android', settings)).toMatchObject({
      host: 'webmail.example.com',
      packageId: 'com.example.stormbox',
      iconUrl: 'https://webmail.example.com/icon-512.png',
      pwaUrl: 'https://webmail.example.com/',
      startUrl: '/?view=attention',
    });
  });

  it('fills in the Windows template', () => {
    const request = pwabuilderRequest('windows', settings);
    expect(request).toMatchObject({
      packageId: 'Example.Stormbox',
      url: 'https://webmail.example.com/?view=attention',
      publisher: { displayName: 'Example "Mail"', commonName: 'CN=Example' },
    });
    expect(JSON.stringify(request)).not.toMatch(/%[A-Z_]+%|undefined/);
  });

  it('names the settings that are missing', () => {
    expect(() => pwabuilderRequest('windows', { APP_ORIGIN: settings.APP_ORIGIN }))
      .toThrow('WINDOWS_PACKAGE_ID, WINDOWS_PUBLISHER_NAME, WINDOWS_PUBLISHER_ID');
    expect(() => pwabuilderRequest('android', { ...settings, APP_ORIGIN: 'http://webmail.example.com' }))
      .toThrow('https');
  });
});

describe('Android asset links', () => {
  it('lists every signing certificate for the package', () => {
    expect(assetLinks({ ...settings, ANDROID_CERT_FINGERPRINTS: `${fingerprint}, ${fingerprint.toLowerCase()}` }))
      .toEqual([{
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.example.stormbox',
          sha256_cert_fingerprints: [fingerprint, fingerprint],
        },
      }]);
  });

  it('is absent without a certificate and rejects a broken configuration', () => {
    expect(assetLinks(settings)).toBeNull();
    expect(() => assetLinks({ ...settings, ANDROID_CERT_FINGERPRINTS: 'AB:CD' })).toThrow('SHA-256');
    expect(() => assetLinks({ ANDROID_CERT_FINGERPRINTS: fingerprint })).toThrow('ANDROID_PACKAGE_ID');
  });
});
