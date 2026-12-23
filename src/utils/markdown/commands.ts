import { EditorSelection, type ChangeSpec, type EditorState } from '@codemirror/state';
import type { Command, EditorView, KeyBinding } from '@codemirror/view';

import { lineClasses } from './live-preview';
import { LIST_MARKER, QUOTE_MARKER } from './preview-items';

interface BlockPrefix {
  quote: string;
  indent: string;
  marker: string;
  task: string;
  /** Length of everything before the line's own text. */
  length: number;
}

/**
 * A lone marker indented under a list item. CommonMark reads it as text of the
 * item above until something follows the marker.
 */
function isEmptyNestedItem(state: EditorState, from: number, indent: number): boolean {
  const line = state.doc.lineAt(from);
  if (!indent || line.number === 1 || !/^[ \t>]*(?:[-*+]|\d+[.)])[ \t]*$/u.test(line.text)) return false;
  const above = blockPrefix(state, state.doc.line(line.number - 1).from);
  return !!above?.marker && indent >= above.indent.length + above.marker.length;
}

/** The quote and list syntax that opens the line at `from`, as the parser reads it. */
function blockPrefix(state: EditorState, from: number): BlockPrefix | null {
  const classes = lineClasses(state, from);
  if (/\bmd-code-block\b/u.test(classes)) return null;
  const { text } = state.doc.lineAt(from);
  const quote = /\bmd-quote\b/u.test(classes) ? QUOTE_MARKER.exec(text)?.[0] ?? '' : '';
  const indent = /^[ \t]*/u.exec(text.slice(quote.length))![0];
  const start = quote.length + indent.length;
  const marker = /\bmd-list\b/u.test(classes) || isEmptyNestedItem(state, from, indent.length)
    ? LIST_MARKER.exec(text.slice(start))?.[0] ?? ''
    : '';
  const task = marker ? /^\[[ xX]\](?:[ \t]+|$)/u.exec(text.slice(start + marker.length))?.[0] ?? '' : '';
  if (!quote && !marker) return null;
  return {
    quote,
    indent: marker ? indent : '',
    marker,
    task,
    length: marker ? start + marker.length + task.length : quote.length,
  };
}

function nextMarker(marker: string): string {
  const ordered = /^(\d+)([.)])/u.exec(marker);
  return ordered ? `${Number(ordered[1]) + 1}${ordered[2]} ` : `${marker[0]} `;
}

function shiftListItem(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view;
  const changes: ChangeSpec[] = [];
  let inList = false;
  const { from, to } = state.selection.main;
  for (let at = from; at <= to;) {
    const line = state.doc.lineAt(at);
    at = line.to + 1;
    const prefix = blockPrefix(state, line.from);
    if (!prefix?.marker) continue;
    const start = line.from + prefix.quote.length;
    if (direction < 0) {
      if (!prefix.indent) continue;
      inList = true;
      const width = Math.min(prefix.indent.length, prefix.marker.length);
      changes.push({ from: start, to: start + width });
      continue;
    }
    const above = line.number > 1
      ? blockPrefix(state, state.doc.line(line.number - 1).from)
      : null;
    if (!above?.marker || above.indent.length < prefix.indent.length) continue;
    inList = true;
    const width = above.indent.length + above.marker.length - prefix.indent.length;
    changes.push({ from: start, insert: ' '.repeat(width) });
  }
  if (!inList) return false;
  view.dispatch({ changes, userEvent: direction > 0 ? 'input.indent' : 'delete.dedent' });
  return true;
}

/**
 * Enter in a list or quote starts the next item. On an empty item it moves
 * out one level, and from the outermost level it leaves the block.
 */
export const continueBlock: Command = (view) => {
  const { state } = view;
  const { main } = state.selection;
  if (state.selection.ranges.length > 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  const prefix = blockPrefix(state, line.from);
  if (!prefix || main.head < line.from + prefix.length) return false;
  if (line.text.slice(prefix.length).trim() === '') {
    if (prefix.indent && shiftListItem(view, -1)) return true;
    // A blank line ends the block; without it the next text would join it.
    const outer = prefix.marker ? prefix.quote : '';
    const insert = `${outer.trimEnd()}${state.lineBreak}${outer}`;
    view.dispatch({
      changes: { from: line.from, to: line.to, insert },
      selection: { anchor: line.from + insert.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }
  const insert = state.lineBreak + prefix.quote + prefix.indent
    + (prefix.marker ? nextMarker(prefix.marker) : '')
    + (prefix.task ? '[ ] ' : '');
  view.dispatch({
    changes: { from: main.head, insert },
    selection: { anchor: main.head + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/** Backspace right after a list or quote marker removes the marker. */
export const deleteBlockMarker: Command = (view) => {
  const { state } = view;
  const { main } = state.selection;
  if (!main.empty) return false;
  const line = state.doc.lineAt(main.head);
  const prefix = blockPrefix(state, line.from);
  if (!prefix || main.head !== line.from + prefix.length) return false;
  const from = line.from + (prefix.marker ? prefix.quote.length + prefix.indent.length : 0);
  view.dispatch({ changes: { from, to: main.head }, userEvent: 'delete.backward' });
  return true;
};

/** Tab nests a list item under the one above; anywhere else it moves focus. */
export const nestListItem: Command = (view) => shiftListItem(view, 1);
export const liftListItem: Command = (view) => shiftListItem(view, -1);

/** Wraps each selected line's text in `marker`, or unwraps text that already has it. */
export function toggleSpan(marker: string): Command {
  const size = marker.length;
  return (view) => {
    const { state } = view;
    view.dispatch(state.changeByRange((range) => {
      const { doc } = state;
      const at = (from: number, to: number) => doc.sliceString(Math.max(0, from), to);
      if (range.empty) {
        const { head } = range;
        const closes = at(head, head + size) === marker;
        if (closes && at(head - size, head) === marker) {
          return {
            changes: { from: head - size, to: head + size },
            range: EditorSelection.cursor(head - size),
          };
        }
        if (closes) return { range: EditorSelection.cursor(head + size) };
        return {
          changes: { from: head, insert: marker + marker },
          range: EditorSelection.cursor(head + size),
        };
      }
      const { from, to } = range;
      const isWrapped = at(from - size, from) === marker && at(to, to + size) === marker
        // `*` beside another `*` belongs to a strong marker.
        && (size > 1 || (at(from - 2, from - 1) !== marker || at(from - 3, from - 2) === marker));
      if (isWrapped) {
        return {
          changes: [{ from: from - size, to: from }, { from: to, to: to + size }],
          range: EditorSelection.range(from - size, to - size),
        };
      }
      const changes: Array<{ from: number; insert: string }> = [];
      for (let start = from; start <= to;) {
        const line = doc.lineAt(start);
        const prefix = blockPrefix(state, line.from)?.length ?? 0;
        const textFrom = Math.max(start, line.from + prefix);
        const text = doc.sliceString(textFrom, Math.max(textFrom, Math.min(to, line.to)));
        const trimmed = text.trim();
        if (trimmed) {
          const lead = textFrom + text.indexOf(trimmed);
          changes.push({ from: lead, insert: marker }, { from: lead + trimmed.length, insert: marker });
        }
        start = line.to + 1;
      }
      if (changes.length === 0) return { range };
      return {
        changes,
        range: EditorSelection.range(
          changes[0].from + size,
          changes.at(-1)!.from + size * (changes.length - 1),
        ),
      };
    }), { scrollIntoView: true, userEvent: 'input' });
    return true;
  };
}

export const LONE_URL = /^(?:https?:\/\/|mailto:)\S+$/iu;

/** A link destination that Markdown reads back as exactly `url`. */
export function linkDestination(url: string): string {
  return /[()<>\\]/u.test(url)
    ? url.replace(/[()<>\\]/gu, (char) => encodeURIComponent(char).replace('(', '%28').replace(')', '%29'))
    : url;
}

/** Turns the selection into a link and leaves the caret where the missing part goes. */
export const insertLink: Command = (view) => {
  const { state } = view;
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  const isUrl = LONE_URL.test(selected.trim());
  const insert = isUrl ? `[](${linkDestination(selected.trim())})` : `[${selected}]()`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + (isUrl || !selected ? 1 : insert.length - 1) },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

export const markdownKeymap: readonly KeyBinding[] = [
  { key: 'Enter', run: continueBlock },
  { key: 'Backspace', run: deleteBlockMarker },
  { key: 'Tab', run: nestListItem, shift: liftListItem },
  { key: 'Mod-b', run: toggleSpan('**'), preventDefault: true },
  { key: 'Mod-i', run: toggleSpan('*'), preventDefault: true },
  { key: 'Mod-Shift-x', run: toggleSpan('~~'), preventDefault: true },
  { key: 'Mod-e', run: toggleSpan('`'), preventDefault: true },
  { key: 'Mod-k', run: insertLink, preventDefault: true },
];
