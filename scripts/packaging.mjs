import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnv } from 'vite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FINGERPRINT = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/;
const PLATFORM_SETTINGS = {
  android: ['APP_ORIGIN', 'ANDROID_PACKAGE_ID'],
  windows: ['APP_ORIGIN', 'WINDOWS_PACKAGE_ID', 'WINDOWS_PUBLISHER_NAME', 'WINDOWS_PUBLISHER_ID'],
};

/** Packaging settings from the environment and Vite's .env files. */
export function packagingSettings(mode = 'production') {
  return loadEnv(mode, ROOT, ['APP_ORIGIN', 'ANDROID_', 'WINDOWS_']);
}

/**
 * Digital Asset Links statement that lets the Android package open the
 * site without browser UI. Null unless a signing certificate is set.
 *
 * @param {Record<string, string | undefined>} settings
 */
export function assetLinks({ ANDROID_PACKAGE_ID: packageId, ANDROID_CERT_FINGERPRINTS: certificates }) {
  if (!certificates) return null;
  if (!packageId) throw new Error('ANDROID_CERT_FINGERPRINTS needs ANDROID_PACKAGE_ID.');
  const fingerprints = certificates.split(',').map((value) => value.trim().toUpperCase());
  if (!fingerprints.every((value) => FINGERPRINT.test(value))) {
    throw new Error('ANDROID_CERT_FINGERPRINTS must be comma-separated SHA-256 fingerprints such as AB:CD:….');
  }
  return [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: packageId, sha256_cert_fingerprints: fingerprints },
  }];
}

/** Vite plugin that publishes /.well-known/assetlinks.json when configured. */
export function assetLinksPlugin() {
  let settings = {};
  return {
    name: 'stormbox-asset-links',
    apply: 'build',
    configResolved(config) {
      settings = packagingSettings(config.mode);
    },
    generateBundle() {
      const links = assetLinks(settings);
      if (!links) return;
      this.emitFile({
        type: 'asset',
        fileName: '.well-known/assetlinks.json',
        source: `${JSON.stringify(links, null, 2)}\n`,
      });
    },
  };
}

/** Fill in a platform's PWABuilder request from its template. */
export function pwabuilderRequest(platform, settings) {
  const missing = PLATFORM_SETTINGS[platform].filter((name) => !settings[name]);
  if (missing.length) throw new Error(`Set ${missing.join(', ')} to package for ${platform}.`);
  const app = new URL(settings.APP_ORIGIN);
  if (app.protocol !== 'https:') throw new Error('APP_ORIGIN must be an https origin.');
  const values = { ...settings, APP_ORIGIN: app.origin, APP_HOST: app.host };
  const template = readFileSync(join(ROOT, 'packaging', platform, 'pwabuilder.json'), 'utf8');
  return JSON.parse(template, (_key, value) => (typeof value === 'string'
    ? value.replace(/%([A-Z_]+)%/g, (_match, name) => values[name])
    : value));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const requested = process.argv.slice(2);
  const platforms = requested.length ? requested : Object.keys(PLATFORM_SETTINGS);
  try {
    const unknown = platforms.find((platform) => !Object.hasOwn(PLATFORM_SETTINGS, platform));
    if (unknown) throw new Error(`Unknown platform "${unknown}". Use android or windows.`);
    const settings = packagingSettings();
    for (const platform of platforms) {
      const request = pwabuilderRequest(platform, settings);
      const directory = join(ROOT, 'packaging', 'out');
      mkdirSync(directory, { recursive: true });
      const file = join(directory, `${platform}.json`);
      writeFileSync(file, `${JSON.stringify(request, null, 2)}\n`);
      console.log(`Wrote ${file}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
