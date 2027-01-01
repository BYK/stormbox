// @vitest-environment happy-dom

import { EditorView, runScopeHandlers } from '@codemirror/view';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

import MarkdownEditor from '../../../src/components/MarkdownEditor.vue';
import { dispatchScriptedPaste } from '../../../src/utils/scripted-paste';

const SIGNATURE = '<div data-stormbox-origin="identity-signature"><p>Ben</p></div>';
const QUOTE = '<div data-stormbox-quoted-content="true" style="display:contents">'
  + '<div>From: Ann</div><blockquote type="cite"><p>Ready?</p></blockquote></div>';

const mounted: Array<{ unmount: () => void }> = [];

// Browsers queue selectionchange; happy-dom fires it inside the DOM write.
const dispatchEvent = document.dispatchEvent.bind(document);
document.dispatchEvent = (event) => {
  if (event.type !== 'selectionchange') return dispatchEvent(event);
  setTimeout(() => dispatchEvent(event));
  return true;
};

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

function mountEditor(initialHtml = '') {
  const wrapper = mount(MarkdownEditor, {
    attachTo: document.body,
    props: { accessibleLabel: 'Message body', initialHtml },
  });
  mounted.push(wrapper);
  const editor = wrapper.get('.editor').element as HTMLElement;
  const view = EditorView.findFromDOM(editor)!;
  const type = (text: string) => view.dispatch(
    view.state.replaceSelection(text), { userEvent: 'input.type' },
  );
  const press = (key: string, options: KeyboardEventInit = {}) =>
    runScopeHandlers(view, new KeyboardEvent('keydown', { key, ...options }), 'editor');
  const set = (text: string, anchor = text.length, head = anchor) => view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor, head },
  });
  /** The document with each embed token shown as its kind. */
  const source = () => view.state.doc.toString()
    .replace(/\uE000([a-z])\d+\uE001/gu, (_token, kind: string) => `{${kind}}`);
  const focus = async () => {
    view.focus();
    await new Promise((resolve) => { setTimeout(resolve, 30); });
  };
  const lastUpdate = () => (wrapper.emitted('update')?.at(-1)?.[0] ?? null) as
    { html: string; text: string } | null;
  return { wrapper, editor, view, type, press, set, source, focus, lastUpdate };
}

describe('MarkdownEditor', () => {
  it('is a labelled text box that does not report a change on open', () => {
    const { wrapper, editor } = mountEditor(`<div><br></div>${SIGNATURE}`);
    expect(editor.getAttribute('role')).toBe('textbox');
    expect(editor.getAttribute('aria-label')).toBe('Message body');
    expect(editor.getAttribute('spellcheck')).toBe('true');
    expect(wrapper.emitted('update')).toBeUndefined();
  });

  it('reports rendered HTML with the Markdown source as plain text', () => {
    const { type, lastUpdate } = mountEditor(`<div><br></div>${SIGNATURE}`);
    type('**Hi** Ann');
    expect(lastUpdate()).toMatchObject({
      html: `<p><strong>Hi</strong> Ann</p>${SIGNATURE}`,
      text: '**Hi** Ann\n\nBen',
    });
  });

  it('shows markers only where the selection touches their span', async () => {
    const { editor, view, set, focus } = mountEditor();
    set('a **b** c', 0);
    await focus();
    const line = () => editor.querySelector('.cm-line')!.textContent;
    expect(line()).toBe('a b c');
    expect(editor.querySelector('.md-strong')!.textContent).toBe('b');
    view.dispatch({ selection: { anchor: 4 } });
    expect(line()).toBe('a **b** c');
    view.dispatch({ selection: { anchor: 9 } });
    expect(line()).toBe('a b c');
  });

  it('keeps text off the lines that embeds occupy', () => {
    const { view, type, source } = mountEditor(`<div><br></div>${SIGNATURE}${QUOTE}`);
    expect(source()).toBe('\n{s}\n\n{q}\n');
    view.dispatch({ selection: { anchor: view.state.doc.length - 1 } });
    type('below');
    expect(source()).toBe('\n{s}\n\n{q}\nbelow');
  });

  it('turns the quoted message into Markdown for inline replies, and undoes it', () => {
    const { wrapper, press, source } = mountEditor(`<div><br></div>${QUOTE}`);
    (wrapper.get('[aria-label="Reply inline: Quoted message"]').element as HTMLElement).click();
    expect(source()).toBe('\nFrom: Ann\n\n> Ready?\n');
    press('z', { ctrlKey: true });
    expect(source()).toBe('\n{q}\n');
  });

  it('replaces only the signature when the sender changes', () => {
    const { wrapper, type, source, view } = mountEditor(`<div><br></div>${SIGNATURE}${QUOTE}`);
    type('Hi');
    const count = wrapper.emitted('update')!.length;
    const next = SIGNATURE.replace('Ben', 'Work Ben');
    wrapper.vm.updateTrackedContent('identity-signature', `<p>Hi</p>${next}${QUOTE}`);
    expect(source()).toBe('Hi\n{s}\n\n{q}\n');
    expect(view.state.selection.main.head).toBe(2);
    expect(wrapper.vm.getContent().html).toContain('Work Ben');
    expect(wrapper.vm.getContent().html).not.toContain('<p>Ben</p>');
    expect(wrapper.emitted('update')).toHaveLength(count);

    wrapper.vm.updateTrackedContent('identity-signature', `<p>Hi</p>${QUOTE}`);
    expect(source()).not.toContain('{s}');
    wrapper.vm.updateTrackedContent('identity-signature', `<p>Hi</p>${SIGNATURE}${QUOTE}`);
    expect(source().indexOf('{s}')).toBeLessThan(source().indexOf('{q}'));
    expect(source()).toContain('{s}');
  });

  it('links the selection when a URL is pasted over it, and restores a scripted demo', () => {
    const { editor, view, source, set } = mountEditor();
    set('see docs');
    dispatchScriptedPaste(editor, { text: ' now' });
    expect(source()).toBe('see docs now');
    const text = editor.querySelector('.cm-line')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 4);
    range.setEnd(text, 8);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    dispatchScriptedPaste(editor, { text: 'https://example.com' });
    expect(source()).toBe('see [docs](https://example.com) now');
    dispatchScriptedPaste(editor, { restore: true });
    expect(view.state.doc.toString()).toBe('see docs');
  });

  it('does not undo a change of sender', () => {
    const { wrapper, type, press, source } = mountEditor(`<div><br></div>${SIGNATURE}`);
    type('Hi');
    wrapper.vm.updateTrackedContent('identity-signature', `<p>Hi</p>${SIGNATURE.replace('Ben', 'Work')}`);
    press('z', { ctrlKey: true });
    expect(source()).toBe('\n{s}\n');
    expect(wrapper.vm.getContent().html).toContain('Work');
  });

  it('restores embeds from its own clipboard text, with Windows line endings too', async () => {
    const { editor, view, source, focus } = mountEditor(`<div><br></div>${SIGNATURE}${QUOTE}`);
    const clipboard = new Map<string, string>();
    const clipboardEvent = (type: string) => Object.assign(
      new Event(type, { bubbles: true, cancelable: true }),
      {
        clipboardData: {
          clearData: () => clipboard.clear(),
          files: [],
          getData: (format: string) => clipboard.get(format) ?? '',
          items: [],
          setData: (format: string, value: string) => clipboard.set(format, value),
        },
      },
    );
    const before = source();
    await focus();
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    editor.dispatchEvent(clipboardEvent('cut'));
    expect(source()).toBe('');
    expect(clipboard.get('text/plain')).toContain('Ben\n\nFrom: Ann');
    clipboard.set('text/plain', clipboard.get('text/plain')!.replace(/\n/gu, '\r\n'));
    editor.dispatchEvent(clipboardEvent('paste'));
    expect(source()).toBe(before);
  });

  it('does not load remote images in a table preview', () => {
    const { editor, set } = mountEditor();
    set('| a |\n| - |\n| ![x](https://t.example/p.gif) |\n\nmore');
    expect(editor.querySelector('.md-table')!.textContent).toContain('![x](https://t.example/p.gif)');
    expect(editor.querySelector('img')).toBeNull();
  });

  it('sends files it cannot inline to the attachments', async () => {
    const { wrapper, editor } = mountEditor();
    const file = new File(['a,b'], 'data.csv', { type: 'text/csv' });
    dispatchScriptedPaste(editor, { files: [file] });
    await expect.poll(() => wrapper.emitted('paste-files')?.[0]?.[0])
      .toEqual([{ file, kind: 'attachment' }]);
  });
});

describe('MarkdownEditor keys', () => {
  const enter = 'Enter';
  it.each([
    ['continues a bullet list', '- a', [enter], '- a\n- '],
    ['numbers the next item', '9. a', [enter], '9. a\n10. '],
    ['continues a task list unchecked', '- [x] a', [enter], '- [x] a\n- [ ] '],
    ['continues a quote', '> a', [enter], '> a\n> '],
    ['leaves a list from an empty item', '- a\n- ', [enter], '- a\n\n'],
    ['moves an empty nested item out', '- a\n  - ', [enter], '- a\n- '],
    ['moves out of an item that was just nested', '- a\n- ', ['Tab', enter], '- a\n- '],
    ['leaves list-like text in code alone', '```\n- a', [enter], '```\n- a\n'],
    ['nests an item under the one above', '- a\n- b', ['Tab'], '- a\n  - b'],
    ['starts a new count when it nests', '1. a\n2. b', ['Tab'], '1. a\n   1. b'],
    ['joins the nested list above', '1. a\n   1. b\n2. c', ['Tab'], '1. a\n   1. b\n   2. c'],
    ['joins the outer count again', '1. a\n   1. b\n   2. c', ['Shift+Tab'], '1. a\n   1. b\n2. c'],
    ['nests one level at a time', '- a\n  - b\n- c', ['Tab'], '- a\n  - b\n  - c'],
    ['nests past a wrapped item', '- a\n  more\n- c', ['Tab'], '- a\n  more\n  - c'],
    ['removes a marker with Backspace', '- a\n- ', ['Backspace'], '- a\n'],
  ])('%s', (_name, before, keys, after) => {
    const { set, press, source } = mountEditor();
    set(before);
    for (const key of keys) {
      const [name, shiftKey] = [key.replace('Shift+', ''), key.startsWith('Shift+')];
      expect(press(name, { shiftKey })).toBe(true);
    }
    expect(source()).toBe(after);
  });

  it('sends an item typed after Tab as a nested list', () => {
    const { set, press, type, lastUpdate } = mountEditor();
    set('1. a');
    press('Enter');
    press('Tab');
    type('b');
    expect(lastUpdate()!.html.replace(/\n/gu, '')).toBe('<ol><li>a<ol><li>b</li></ol></li></ol>');
  });

  it('nests every selected item under the one above them', () => {
    const { set, press, source } = mountEditor();
    set('1. a\n2. b\n3. c', 5, 14);
    press('Tab');
    expect(source()).toBe('1. a\n   1. b\n   2. c');
  });

  it('leaves Tab to move focus outside a list', () => {
    const { set, press } = mountEditor();
    set('text');
    expect(press('Tab')).toBe(false);
  });

  it.each([
    ['b', '**word**'],
    ['i', '*word*'],
    ['e', '`word`'],
  ])('wraps and unwraps the selection with Ctrl+%s', (key, wrapped) => {
    const { set, press, source } = mountEditor();
    set('word', 0, 4);
    press(key, { ctrlKey: true });
    expect(source()).toBe(wrapped);
    press(key, { ctrlKey: true });
    expect(source()).toBe('word');
  });

  it('italicizes text that is already bold', () => {
    const { set, press, source } = mountEditor();
    set('**word**', 2, 6);
    press('i', { ctrlKey: true });
    expect(source()).toBe('***word***');
    press('i', { ctrlKey: true });
    expect(source()).toBe('**word**');
  });

  it('formats each selected line on its own, after its marker', () => {
    const { set, press, source } = mountEditor();
    set('- a\n- b', 0, 7);
    press('b', { ctrlKey: true });
    expect(source()).toBe('- **a**\n- **b**');
  });

  it('leaves Ctrl+Enter to the composer', () => {
    const { set, press, source } = mountEditor();
    set('- a');
    expect(press('Enter', { ctrlKey: true })).toBe(false);
    expect(source()).toBe('- a');
  });
});
