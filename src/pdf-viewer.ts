import './pdf-viewer.css';

const PDF_VIEWER_CHANNEL_PREFIX = 'stormbox-pdf-viewer:';
const PDF_VIEWER_LOAD_TIMEOUT_MS = 30_000;

interface PdfViewerMessage {
  type?: string;
  blob?: Blob;
  name?: string;
  message?: string;
}

const status = document.querySelector<HTMLParagraphElement>('#pdf-viewer-status');
const frame = document.querySelector<HTMLIFrameElement>('#pdf-viewer-frame');
const pages = document.querySelector<HTMLElement>('#pdf-viewer-pages');
const toolbar = document.querySelector<HTMLElement>('#pdf-viewer-toolbar');
const nameLabel = document.querySelector<HTMLElement>('#pdf-viewer-name');
const downloadLink = document.querySelector<HTMLAnchorElement>('#pdf-viewer-download');

function showError(message: string): void {
  if (!status) return;
  status.textContent = message;
  status.setAttribute('role', 'alert');
  status.hidden = false;
}

function viewerToken(): string | null {
  try {
    const token = decodeURIComponent(window.location.hash.slice(1));
    return /^[0-9a-f-]{36}$/iu.test(token) ? token : null;
  } catch {
    return null;
  }
}

function showInBrowserViewer(url: string): void {
  frame.addEventListener('load', () => {
    status.hidden = true;
  }, { once: true });
  frame.src = url;
  frame.hidden = false;
}

/** Android browsers open PDFs only as downloads or whole tabs, never in a frame. */
function needsPages(): boolean {
  return navigator.pdfViewerEnabled === false || /\bAndroid\b/u.test(navigator.userAgent);
}

async function showAsPages(blob: Blob, url: string, name: string): Promise<void> {
  nameLabel.textContent = name;
  downloadLink.href = url;
  downloadLink.download = name;
  toolbar.hidden = false;
  document.body.classList.add('pdf-viewer--pages');
  try {
    const { showPdfPages } = await import('./pdf-pages');
    pages.hidden = false;
    await showPdfPages(pages, blob);
    status.hidden = true;
  } catch (error) {
    pages.hidden = true;
    showError((error as Error)?.name === 'PasswordException'
      ? 'This PDF is password protected. Download it to open it in another app.'
      : 'This PDF could not be displayed. Download it to open it in another app.');
  }
}

const token = viewerToken();
if (!token || !status || !frame || !pages || !toolbar || !nameLabel || !downloadLink) {
  showError('This PDF viewer link is invalid. Close this tab and try again.');
} else {
  const channel = new BroadcastChannel(`${PDF_VIEWER_CHANNEL_PREFIX}${token}`);
  const timeout = window.setTimeout(() => {
    channel.close();
    showError('The PDF did not arrive. Close this tab and try again.');
  }, PDF_VIEWER_LOAD_TIMEOUT_MS);

  channel.onmessage = (event: MessageEvent<PdfViewerMessage>) => {
    const message = event.data;
    if (message?.type === 'error') {
      window.clearTimeout(timeout);
      channel.close();
      showError(message.message || 'The PDF could not be opened.');
      return;
    }
    if (
      message?.type !== 'pdf'
      || !(message.blob instanceof Blob)
      || message.blob.type !== 'application/pdf'
    ) {
      return;
    }

    window.clearTimeout(timeout);
    channel.close();
    const url = URL.createObjectURL(message.blob);
    document.title = message.name || 'PDF attachment';
    if (needsPages()) {
      void showAsPages(message.blob, url, message.name || 'attachment.pdf');
    } else {
      showInBrowserViewer(url);
    }
    window.addEventListener('pagehide', () => URL.revokeObjectURL(url), { once: true });
  };

  channel.postMessage({ type: 'ready' });
}
