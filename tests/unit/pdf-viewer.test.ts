// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { showPdfPages } = vi.hoisted(() => ({
  showPdfPages: vi.fn<(container: HTMLElement, blob: Blob) => Promise<void>>(),
}));
vi.mock('../../src/pdf-pages', () => ({ showPdfPages }));

const html = readFileSync('pdf-viewer.html', 'utf8');
const TOKEN = '5b7d3c1e-0000-4000-8000-000000000001';
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0.0.0 Safari/537.36';
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; K) Chrome/150.0.0.0 Mobile Safari/537.36';

class FakeChannel {
  static last: FakeChannel;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage = vi.fn();
  close = vi.fn();
  constructor(readonly name: string) { FakeChannel.last = this; }
}

const element = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#pdf-viewer-${id}`)!;

async function open({ pdfViewerEnabled, userAgent }: { pdfViewerEnabled: boolean; userAgent: string }) {
  vi.stubGlobal('navigator', { pdfViewerEnabled, userAgent });
  const blob = new Blob(['%PDF-'], { type: 'application/pdf' });
  await import('../../src/pdf-viewer');
  FakeChannel.last.onmessage!({ data: { type: 'pdf', blob, name: 'invoice.pdf' } });
  return blob;
}

beforeEach(() => {
  vi.resetModules();
  showPdfPages.mockReset().mockResolvedValue();
  document.documentElement.innerHTML = new DOMParser()
    .parseFromString(html, 'text/html').documentElement.innerHTML;
  window.location.hash = TOKEN;
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  URL.createObjectURL = vi.fn(() => 'about:blank#pdf');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

describe('PDF viewer tab (AT-1.7)', () => {
  it('uses the browser PDF viewer where a page can embed one', async () => {
    await open({ pdfViewerEnabled: true, userAgent: DESKTOP });
    expect(element<HTMLIFrameElement>('frame').src).toBe('about:blank#pdf');
    expect(element('frame').hidden).toBe(false);
    expect(element('toolbar').hidden).toBe(true);
    expect(showPdfPages).not.toHaveBeenCalled();
  });

  it.each([
    ['reports no PDF viewer', { pdfViewerEnabled: false, userAgent: DESKTOP }],
    ['runs on Android', { pdfViewerEnabled: true, userAgent: ANDROID }],
  ])('draws the pages and offers a download where the browser %s', async (_, browser) => {
    const blob = await open(browser);
    await vi.waitFor(() => expect(element('status').hidden).toBe(true));
    expect(showPdfPages).toHaveBeenCalledWith(element('pages'), blob);
    expect(element('pages').hidden).toBe(false);
    expect(element('frame').hidden).toBe(true);
    expect(element('toolbar').hidden).toBe(false);
    expect(element<HTMLAnchorElement>('download').href).toBe('about:blank#pdf');
    expect(element<HTMLAnchorElement>('download').download).toBe('invoice.pdf');
  });

  it.each([
    ['PasswordException', /password protected/u],
    ['InvalidPDFException', /could not be displayed/u],
  ])('keeps the download when drawing fails with %s', async (name, message) => {
    showPdfPages.mockRejectedValue(Object.assign(new Error('failed'), { name }));
    await open({ pdfViewerEnabled: false, userAgent: ANDROID });
    await vi.waitFor(() => expect(element('status').textContent).toMatch(message));
    expect(element('status').hidden).toBe(false);
    expect(element('pages').hidden).toBe(true);
    expect(element('toolbar').hidden).toBe(false);
  });
});
