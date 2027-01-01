// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { showPdfPages } = vi.hoisted(() => ({
  showPdfPages: vi.fn<(container: HTMLElement, blob: Blob) => Promise<() => void>>(),
}));
vi.mock('../../src/pdf-pages', () => ({ showPdfPages }));

const html = readFileSync('pdf-viewer.html', 'utf8');
const TOKEN = '5b7d3c1e-0000-4000-8000-000000000001';

class FakeChannel {
  static last: FakeChannel;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage = vi.fn();
  close = vi.fn();
  constructor(readonly name: string) { FakeChannel.last = this; }
}

const element = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#pdf-viewer-${id}`)!;

async function open(pdfViewerEnabled: boolean) {
  vi.stubGlobal('navigator', { pdfViewerEnabled });
  const blob = new Blob(['%PDF-'], { type: 'application/pdf' });
  await import('../../src/pdf-viewer');
  FakeChannel.last.onmessage!({ data: { type: 'pdf', blob, name: 'invoice.pdf' } });
  return blob;
}

beforeEach(() => {
  vi.resetModules();
  showPdfPages.mockReset().mockResolvedValue(() => {});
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
    await open(true);
    expect(element<HTMLIFrameElement>('frame').src).toBe('about:blank#pdf');
    expect(element('frame').hidden).toBe(false);
    expect(element('toolbar').hidden).toBe(true);
    expect(showPdfPages).not.toHaveBeenCalled();
  });

  it('draws the pages and offers a download where the browser reports no PDF viewer', async () => {
    const blob = await open(false);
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
    await open(false);
    await vi.waitFor(() => expect(element('status').textContent).toMatch(message));
    expect(element('status').hidden).toBe(false);
    expect(element('pages').hidden).toBe(true);
    expect(element('toolbar').hidden).toBe(false);
  });
});
