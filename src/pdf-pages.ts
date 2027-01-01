import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import './pdf-pages.css';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

/** Extra resolution, so text stays readable after a pinch zoom. */
const OVERSAMPLING = 1.5;
/** Stays below the canvas size limits of mobile browsers. */
const MAX_CANVAS_PIXELS = 8_000_000;
/** Pages this close to the viewport are drawn; the rest hold no canvas. */
const RENDER_MARGIN = '100% 0px';

GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * Draw every page of a PDF into `container`, each as it nears the viewport.
 * Pages are canvases only: no links, forms, or document scripts. Resolves
 * once the first page is on screen, and rejects if the file cannot be read.
 * The returned function stops drawing and frees the file.
 */
export async function showPdfPages(container: HTMLElement, blob: Blob): Promise<() => void> {
  const document = await getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    cMapUrl: `${__PDFJS_ASSETS__}cmaps/`,
    iccUrl: `${__PDFJS_ASSETS__}iccs/`,
    standardFontDataUrl: `${__PDFJS_ASSETS__}standard_fonts/`,
    wasmUrl: `${__PDFJS_ASSETS__}wasm/`,
    enableXfa: false,
  }).promise;

  const firstPage = await document.getPage(1);
  const pages = Array.from({ length: document.numPages }, (_, index) =>
    createPage(document, index + 1, firstPage));
  container.replaceChildren(...pages.map((page) => page.element));
  await pages[0].show();

  const pageFor = new Map(pages.map((page) => [page.element as Element, page]));
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const page = pageFor.get(entry.target);
      if (entry.isIntersecting) void page?.show().catch(() => page.fail());
      else page?.hide();
    }
  }, { rootMargin: RENDER_MARGIN });
  for (const page of pages) observer.observe(page.element);
  return () => {
    observer.disconnect();
    for (const page of pages) page.hide();
    void document.loadingTask.destroy();
  };
}

function createPage(document: PDFDocumentProxy, number: number, firstPage: PDFPageProxy) {
  const element = window.document.createElement('div');
  element.className = 'pdf-page';
  element.setAttribute('role', 'img');
  element.setAttribute('aria-label', `Page ${number} of ${document.numPages}`);
  // Most documents use one page size, so the first page's size reserves the
  // right space until this page has loaded.
  setSize(element, firstPage);

  let shown: Promise<void> | null = null;
  let generation = 0;

  async function render(current: number): Promise<void> {
    const page = number === 1 ? firstPage : await document.getPage(number);
    if (current !== generation) return;
    setSize(element, page);
    const natural = page.getViewport({ scale: 1 });
    const wanted = (element.clientWidth / natural.width)
      * Math.max(window.devicePixelRatio, 1) * OVERSAMPLING;
    const largest = Math.sqrt(MAX_CANVAS_PIXELS / (natural.width * natural.height));
    const viewport = page.getViewport({ scale: Math.min(wanted, largest) });
    const canvas = window.document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvas, viewport }).promise;
    if (current === generation) element.replaceChildren(canvas);
    page.cleanup();
  }

  return {
    element,
    show(): Promise<void> {
      shown ??= render(generation);
      return shown;
    },
    hide(): void {
      generation += 1;
      shown = null;
      element.replaceChildren();
    },
    fail(): void {
      element.textContent = `Page ${number} could not be displayed.`;
    },
  };
}

function setSize(element: HTMLElement, page: PDFPageProxy): void {
  const { width, height } = page.getViewport({ scale: 1 });
  element.style.aspectRatio = `${width} / ${height}`;
}
