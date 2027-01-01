// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PdfViewerDialog from '../../../src/components/PdfViewerDialog.vue';

const { showPdfPages, stop } = vi.hoisted(() => ({
  showPdfPages: vi.fn<(container: HTMLElement, blob: Blob) => Promise<() => void>>(),
  stop: vi.fn(),
}));
vi.mock('../../../src/pdf-pages', () => ({ showPdfPages }));

const blob = new Blob(['%PDF-'], { type: 'application/pdf' });
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const open = async () => {
  const wrapper = mount(PdfViewerDialog, { props: { blob, name: 'scan.pdf' }, attachTo: document.body });
  await vi.waitFor(() => expect(showPdfPages).toHaveBeenCalled());
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  showPdfPages.mockReset().mockResolvedValue(stop);
  stop.mockReset();
  URL.createObjectURL = vi.fn(() => 'blob:scan');
  URL.revokeObjectURL = vi.fn();
  history.replaceState({ reader: 'open' }, '');
});
afterEach(() => vi.restoreAllMocks());

describe('in-app PDF viewer (AT-1.7)', () => {
  it('draws the pages, offers a download, and frees the file when closed', async () => {
    const wrapper = await open();
    expect(dialog().getAttribute('aria-label')).toBe('scan.pdf');
    expect(dialog().querySelector('.pdf-dialog__status')).toBeNull();
    const link = dialog().querySelector('a')!;
    expect(link.getAttribute('href')).toBe('blob:scan');
    expect(link.download).toBe('scan.pdf');
    wrapper.unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('closes on Back without passing the event to the app navigation', async () => {
    const appNavigation = vi.fn();
    window.addEventListener('popstate', appNavigation);
    const wrapper = await open();
    expect(history.state).toEqual({ reader: 'open', stormboxPdfViewer: true });

    window.dispatchEvent(new PopStateEvent('popstate', { state: { reader: 'open' } }));
    expect(wrapper.emitted('close')).toHaveLength(1);
    expect(appNavigation).not.toHaveBeenCalled();
    window.removeEventListener('popstate', appNavigation);
    wrapper.unmount();
  });

  it('goes back from its own history entry when the close button is used', async () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const wrapper = await open();
    dialog().querySelector<HTMLElement>('[aria-label="Close PDF"]')!.click();
    expect(back).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it('leaves history alone once the app has moved on', async () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const wrapper = await open();
    history.pushState({ ...history.state, reader: 'other' }, '');
    wrapper.unmount();
    expect(back).not.toHaveBeenCalled();
  });

  it('says why a file cannot be shown and keeps the download', async () => {
    showPdfPages.mockRejectedValue(Object.assign(new Error('failed'), { name: 'PasswordException' }));
    const wrapper = await open();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toMatch(/password protected/u);
    expect(dialog().querySelector('a')!.download).toBe('scan.pdf');
    wrapper.unmount();
  });
});
