import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  attachmentPreviewKind,
  decodePlainTextPreview,
  formatAttachmentSize,
  hasMatchingRasterSignature,
  MAX_RASTER_PREVIEW_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  savableBlob,
  sanitizeAttachmentFilename,
  shouldSuppressResolvedCidPart,
} from '../../../src/utils/attachment-presentation';
import { attachmentPart as part } from '../_fixtures/rows';

describe('PDF attachments', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['application/octet-stream', 'CS4910381733_20270101125704.pdf', 'pdf-browser'],
    ['application/octet-stream', 'SCAN.PDF', 'pdf-browser'],
    [null, 'scan.pdf', 'pdf-browser'],
    ['application/x-pdf', 'scan', 'pdf-browser'],
    ['application/octet-stream', 'scan.pdf.exe', 'download-only'],
    ['application/zip', 'scan.pdf', 'download-only'],
  ])('classifies %s named %s as %s', (mime_type, name, kind) => {
    expect(attachmentPreviewKind(part({ mime_type, name }))).toBe(kind);
  });

  const FIREFOX_ANDROID = 'Mozilla/5.0 (Android 16; Mobile; rv:150.0) Gecko/150.0 Firefox/150.0';
  const CHROME_ANDROID = 'Mozilla/5.0 (Linux; Android 16; K) Chrome/150.0.0.0 Mobile Safari/537.36';
  const FIREFOX_DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0';
  it.each([
    [FIREFOX_ANDROID, 'application/pdf', 'a.pdf', 'application/x-pdf'],
    [FIREFOX_ANDROID, 'application/octet-stream', 'a.pdf', 'application/x-pdf'],
    [FIREFOX_ANDROID, 'application/zip', 'a.zip', 'application/zip'],
    [CHROME_ANDROID, 'application/pdf', 'a.pdf', 'application/pdf'],
    [FIREFOX_DESKTOP, 'application/pdf', 'a.pdf', 'application/pdf'],
  ])('in %s saves %s (%s) as %s', async (userAgent, type, name, saved) => {
    vi.stubGlobal('navigator', { userAgent });
    const blob = savableBlob(new Blob(['%PDF-'], { type }), name);
    expect(blob.type).toBe(saved);
    expect(await blob.text()).toBe('%PDF-');
  });
});

describe('formatAttachmentSize', () => {
  it.each([
    [0, '0 B'],
    [900, '900 B'],
    [1023, '1023 B'],
    [1024, '1 KiB'],
    [1500, '2 KiB'],
    [1024 * 1024 - 1, '1024 KiB'],
    [1024 * 1024, '1.0 MiB'],
    [1_101_005, '1.1 MiB'],
    [1.5 * 1024 * 1024, '1.5 MiB'],
    [2_034_237, '1.9 MiB'],
    [1024 ** 3, '1024.0 MiB'],
  ])('labels %d bytes as %s', (bytes, label) => {
    expect(formatAttachmentSize(bytes)).toBe(label);
  });
});

describe('attachment presentation classification', () => {
  it('auto-previews only bounded allowlisted rasters', () => {
    expect(attachmentPreviewKind(part({
      mime_type: 'image/png',
      size: MAX_RASTER_PREVIEW_BYTES,
    }))).toBe('raster-auto');
    expect(attachmentPreviewKind(part({
      mime_type: 'image/png',
      size: MAX_RASTER_PREVIEW_BYTES + 1,
    }))).toBe('download-only');
    expect(attachmentPreviewKind(part({
      mime_type: 'image/png',
      size: null,
    }))).toBe('raster-auto');
    expect(attachmentPreviewKind(part({
      mime_type: 'image/vnd.microsoft.icon',
      size: 1024,
    }))).toBe('raster-auto');
  });

  it('keeps plain text on demand, opens PDFs, and leaves active formats download-only', () => {
    expect(attachmentPreviewKind(part({ mime_type: 'text/plain' })))
      .toBe('text-on-demand');
    expect(attachmentPreviewKind(part({ mime_type: 'text/plain', size: null })))
      .toBe('text-on-demand');
    expect(attachmentPreviewKind(part({ mime_type: 'application/pdf' })))
      .toBe('pdf-browser');
    for (const mimeType of [
      'image/svg+xml',
      'text/html',
      'application/xml',
      'application/zip',
      'application/javascript',
    ]) {
      expect(attachmentPreviewKind(part({ mime_type: mimeType })))
        .toBe('download-only');
    }
  });

  it('suppresses only successfully resolved non-attachment CID parts', () => {
    const resolved = new Set(['part-1']);
    expect(shouldSuppressResolvedCidPart(part({
      disposition: 'inline',
      cid: 'logo@example.test',
    }), resolved)).toBe(true);
    expect(shouldSuppressResolvedCidPart(part({
      disposition: 'attachment',
      cid: 'logo@example.test',
    }), resolved)).toBe(false);
    expect(shouldSuppressResolvedCidPart(part({
      disposition: 'inline',
      cid: 'logo@example.test',
    }), new Set())).toBe(false);
    expect(shouldSuppressResolvedCidPart(part({
      disposition: 'inline',
      cid: null,
    }), resolved)).toBe(false);
  });
});

describe('raster signature validation', () => {
  it('requires the declared type and magic bytes to agree', async () => {
    const png = new Blob([
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ]);
    await expect(hasMatchingRasterSignature(png, 'image/png')).resolves.toBe(true);
    await expect(hasMatchingRasterSignature(png, 'image/jpeg')).resolves.toBe(false);
    await expect(hasMatchingRasterSignature(png, 'image/svg+xml')).resolves.toBe(false);
  });

  it('recognizes WebP and AVIF container brands at their fixed offsets', async () => {
    const webp = new Blob([new TextEncoder().encode('RIFF1234WEBPVP8 ')]);
    const avif = new Blob([new Uint8Array([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70,
      0x61, 0x76, 0x69, 0x66,
      0x00, 0x00, 0x00, 0x00,
      0x61, 0x76, 0x69, 0x66,
    ])]);
    await expect(hasMatchingRasterSignature(webp, 'image/webp')).resolves.toBe(true);
    await expect(hasMatchingRasterSignature(avif, 'image/avif')).resolves.toBe(true);
  });
});

describe('safe attachment text and filenames', () => {
  it('caps decoded text and reports metadata-backed truncation', async () => {
    const blob = new Blob(['safe text']);
    await expect(decodePlainTextPreview(
      blob,
      'utf-8',
      MAX_TEXT_PREVIEW_BYTES + 20,
    )).resolves.toEqual({
      text: 'safe text',
      truncated: true,
    });
  });

  it('uses one lookahead byte to detect truncation without declared size', async () => {
    const blob = new Blob(['x'.repeat(MAX_TEXT_PREVIEW_BYTES + 1)]);
    const preview = await decodePlainTextPreview(blob, 'utf-8', null);

    expect(preview.text).toHaveLength(MAX_TEXT_PREVIEW_BYTES);
    expect(preview.truncated).toBe(true);
  });

  it('falls back to UTF-8 for unsupported declared charsets', async () => {
    await expect(decodePlainTextPreview(
      new Blob(['safe text']),
      'not-a-real-charset',
      9,
    )).resolves.toEqual({
      text: 'safe text',
      truncated: false,
    });
  });

  it('removes path, control, bidi, and reserved-name hazards', () => {
    expect(sanitizeAttachmentFilename('../../reports/q4.txt')).toBe('q4.txt');
    expect(sanitizeAttachmentFilename('..\\..\\evil\u0000\u202e.txt')).toBe('evil.txt');
    expect(sanitizeAttachmentFilename('CON.txt')).toBe('_CON.txt');
    expect(sanitizeAttachmentFilename('CON .txt')).toBe('_CON .txt');
    expect(sanitizeAttachmentFilename('...')).toBe('attachment');
    expect(sanitizeAttachmentFilename(null)).toBe('attachment');
  });
});
