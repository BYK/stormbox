import {
  ChangeSet,
  EditorSelection,
  EditorState,
  Facet,
  StateEffect,
  StateField,
  type Extension,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  WidgetType,
  type DecorationSet,
} from '@codemirror/view';

import { TRACKED_ORIGIN_ATTRIBUTE } from '../compose-provenance';
import { sanitizeRichTextToDOMFragment } from '../rich-text';
import { embedHtml, renderMarkdown, TASK_CHECKED, TASK_UNCHECKED } from './render';
import {
  blockEmbedBreaks,
  isBlockEmbed,
  type EmbedKind,
  type EmbedRegistry,
  type EmbedToken,
} from './embeds';
import { approximateMarkdown, quotedMarkdown } from './import-html';
import { previewItems, type MarkerGlyph, type PreviewItem } from './preview-items';

const MIN_IMAGE_WIDTH = 24;

const EMBED_LABELS: Record<Exclude<EmbedKind, 'image'>, { name: string; edit: string }> = {
  html: { name: 'Styled content', edit: 'Edit as Markdown' },
  quote: { name: 'Quoted message', edit: 'Reply inline' },
  signature: { name: 'Signature', edit: 'Edit' },
};

class GlyphWidget extends WidgetType {
  constructor(private readonly glyph: MarkerGlyph) {
    super();
  }

  override eq(other: GlyphWidget): boolean {
    return JSON.stringify(other.glyph) === JSON.stringify(this.glyph);
  }

  override toDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = `md-glyph md-glyph--${this.glyph.type}`;
    switch (this.glyph.type) {
      case 'bullet':
        element.textContent = '•';
        break;
      case 'number':
        element.textContent = this.glyph.text;
        break;
      case 'rule':
        break;
      case 'task':
        element.textContent = this.glyph.checked ? TASK_CHECKED : TASK_UNCHECKED;
    }
    return element;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

class PlaceholderWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  override eq(other: PlaceholderWidget): boolean {
    return other.text === this.text;
  }

  override toDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'md-placeholder';
    element.setAttribute('aria-hidden', 'true');
    element.textContent = this.text;
    return element;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

/** Reports size changes (a decoded image, a wrapped line) so caret geometry stays right. */
function observeSize(element: HTMLElement, view: EditorView): void {
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    if (element.isConnected) view.requestMeasure();
    else observer.disconnect();
  });
  observer.observe(element);
}

class TableWidget extends WidgetType {
  constructor(private readonly source: string, private readonly registry: EmbedRegistry) {
    super();
  }

  override eq(other: TableWidget): boolean {
    return other.source === this.source && other.registry === this.registry;
  }

  override toDOM(view: EditorView): HTMLElement {
    const element = document.createElement('div');
    element.className = 'md-table';
    const content = document.createElement('div');
    content.inert = true;
    content.append(sanitizeRichTextToDOMFragment(
      this.registry.replaceTokens(renderMarkdown(this.source, { isPreview: true }), embedHtml),
    ));
    element.append(content);
    element.addEventListener('mousedown', (event) => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(element) } });
      view.focus();
    });
    observeSize(element, view);
    return element;
  }
}

/** Where the token drawn by `element` is now. */
function tokenAt(view: EditorView, element: HTMLElement, token: EmbedToken): EmbedToken | null {
  const at = view.posAtDOM(element);
  return view.state.field(previewField).tokens.find((candidate) =>
    candidate.id === token.id && candidate.from <= at && candidate.to >= at) ?? null;
}

class ImageWidget extends WidgetType {
  constructor(private readonly token: EmbedToken, private readonly registry: EmbedRegistry) {
    super();
  }

  override eq(other: ImageWidget): boolean {
    return other.token.id === this.token.id && other.registry === this.registry;
  }

  override toDOM(view: EditorView): HTMLElement {
    const element = document.createElement('span');
    element.className = 'md-embed-image';
    element.contentEditable = 'false';
    element.append(sanitizeRichTextToDOMFragment(this.token.embed.html));
    const image = element.querySelector('img');
    if (image) {
      image.draggable = false;
      const handle = document.createElement('span');
      handle.className = 'md-embed-image__resize';
      handle.title = 'Drag to resize';
      handle.addEventListener('pointerdown', (event) => this.resize(event, view, element, image));
      element.append(handle);
    }
    observeSize(element, view);
    return element;
  }

  override ignoreEvent(event: Event): boolean {
    return event.target instanceof Element
      && event.target.classList.contains('md-embed-image__resize');
  }

  private resize(
    down: PointerEvent,
    view: EditorView,
    element: HTMLElement,
    image: HTMLImageElement,
  ): void {
    down.preventDefault();
    const handle = down.currentTarget as HTMLElement;
    const startWidth = image.getBoundingClientRect().width;
    const direction = view.textDirection === 1 ? -1 : 1;
    let width = Math.round(startWidth);
    const move = (event: PointerEvent) => {
      width = Math.max(
        MIN_IMAGE_WIDTH,
        Math.round(startWidth + (event.clientX - down.clientX) * direction),
      );
      image.style.width = `${width}px`;
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      const token = tokenAt(view, element, this.token);
      if (!token || width === Math.round(startWidth)) return;
      const resized = sanitizeRichTextToDOMFragment(token.embed.html).querySelector('img');
      if (!resized) return;
      resized.setAttribute('width', String(width));
      resized.style.removeProperty('width');
      const insert = this.registry.add({ kind: 'image', html: resized.outerHTML });
      view.dispatch({ changes: { from: token.from, to: token.to, insert } });
    };
    handle.setPointerCapture(down.pointerId);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }
}

class BlockEmbedWidget extends WidgetType {
  constructor(private readonly token: EmbedToken, private readonly registry: EmbedRegistry) {
    super();
  }

  override eq(other: BlockEmbedWidget): boolean {
    return other.token.id === this.token.id && other.registry === this.registry;
  }

  override toDOM(view: EditorView): HTMLElement {
    const kind = this.token.embed.kind as Exclude<EmbedKind, 'image'>;
    const labels = EMBED_LABELS[kind];
    const element = document.createElement('div');
    element.className = `md-embed md-embed--${kind}`;
    element.contentEditable = 'false';
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', labels.name);

    const actions = document.createElement('div');
    actions.className = 'md-embed__actions';
    actions.append(
      this.button(labels.edit, `${labels.edit}: ${labels.name}`, () => this.convert(view, element)),
      this.button('Remove', `Remove ${labels.name.toLowerCase()}`, () => {
        this.replace(view, element, '');
      }),
    );
    // Inert content cannot take focus or follow its links out of the app.
    const content = document.createElement('div');
    content.className = 'md-embed__content';
    content.inert = true;
    if (this.token.embed.originId) {
      content.setAttribute(TRACKED_ORIGIN_ATTRIBUTE, this.token.embed.originId);
    }
    content.append(sanitizeRichTextToDOMFragment(this.token.embed.html));
    // The editable line above already sets a quote apart from the reply.
    while (kind === 'quote' && content.firstChild?.nodeName === 'BR') content.firstChild.remove();
    element.append(actions, content);
    observeSize(element, view);
    return element;
  }

  private button(text: string, label: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'md-embed__action';
    button.textContent = text;
    button.setAttribute('aria-label', label);
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', run);
    return button;
  }

  private convert(view: EditorView, element: HTMLElement): void {
    const { embed } = this.token;
    this.replace(view, element, embed.kind === 'quote'
      ? quotedMarkdown(embed.html, this.registry)
      : approximateMarkdown(embed.html, this.registry));
  }

  private replace(view: EditorView, element: HTMLElement, markdown: string): void {
    const token = tokenAt(view, element, this.token);
    if (!token) return;
    const { doc } = view.state;
    const line = doc.lineAt(token.from);
    const above = line.number > 1 ? doc.line(line.number - 1) : null;
    // Markdown would otherwise continue the paragraph above.
    const insert = markdown && above && above.text.trim() !== '' ? `\n${markdown}` : markdown;
    view.dispatch({
      changes: { from: token.from, to: token.to, insert },
      selection: { anchor: token.from + insert.length - markdown.length },
      userEvent: markdown ? 'input' : 'delete',
      scrollIntoView: true,
    });
    view.focus();
  }
}

interface PreviewState {
  items: readonly PreviewItem[];
  tokens: readonly EmbedToken[];
  focused: boolean;
  isBlank: boolean;
  decorations: DecorationSet;
  atoms: DecorationSet;
}

interface PreviewConfig {
  registry: EmbedRegistry;
  /** Hint shown while the user has written nothing. */
  placeholder: string;
}

const previewConfig = Facet.define<PreviewConfig, PreviewConfig>({
  combine: (values) => values[0],
});

const focusEffect = StateEffect.define<boolean>();

function touchesSelection(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

function decorate(
  state: EditorState,
  preview: Omit<PreviewState, 'atoms' | 'decorations'>,
): PreviewState {
  const { registry, placeholder } = state.facet(previewConfig);
  const ranges: Range<Decoration>[] = [];
  const atoms: Range<Decoration>[] = [];
  const active = (from: number, to: number) => preview.focused && touchesSelection(state, from, to);
  for (const item of preview.items) {
    switch (item.type) {
      case 'embed': {
        const block = isBlockEmbed(item.token.embed);
        const widget = block
          ? new BlockEmbedWidget(item.token, registry)
          : new ImageWidget(item.token, registry);
        const range = Decoration.replace({ widget, block }).range(item.from, item.to);
        ranges.push(range);
        atoms.push(range);
        break;
      }
      case 'line':
        ranges.push(Decoration.line({ class: item.className }).range(item.at));
        break;
      case 'marker':
        ranges.push(active(item.reveal.from, item.reveal.to)
          ? Decoration.mark({ class: 'md-marker' }).range(item.from, item.to)
          : Decoration.replace(item.glyph ? { widget: new GlyphWidget(item.glyph) } : {})
              .range(item.from, item.to));
        break;
      case 'style':
        ranges.push(Decoration.mark({ class: item.className }).range(item.from, item.to));
        break;
      case 'table':
        if (active(item.from, item.to)) {
          for (let at = item.from; at <= item.to; at = state.doc.lineAt(at).to + 1) {
            ranges.push(Decoration.line({ class: 'md-table-source' }).range(state.doc.lineAt(at).from));
          }
        } else {
          ranges.push(Decoration.replace({
            widget: new TableWidget(item.source, registry), block: true,
          }).range(state.doc.lineAt(item.from).from, state.doc.lineAt(item.to).to));
        }
    }
  }
  if (preview.isBlank && placeholder) {
    ranges.push(Decoration.widget({ widget: new PlaceholderWidget(placeholder), side: 1 }).range(0));
  }
  return {
    ...preview,
    decorations: Decoration.set(ranges, true),
    atoms: Decoration.set(atoms, true),
  };
}

/** Line classes the parser gave the line that starts at `from`, for editing commands. */
export function lineClasses(state: EditorState, from: number): string {
  return state.field(previewField).items
    .map((item) => (item.type === 'line' && item.at === from ? item.className : ''))
    .join(' ');
}

/**
 * Gives every block embed a line of its own with an editable line on each
 * side, and keeps the caret on those lines: the browser cannot type beside
 * the widget itself.
 */
function isolateBlockEmbeds(registry: EmbedRegistry): Extension {
  return EditorState.transactionFilter.of((transaction) => {
    if (!transaction.docChanged && !transaction.selection) return transaction;
    const { newDoc, newSelection } = transaction;
    const source = newDoc.toString();
    const tokens = registry.blockTokens(source);
    if (tokens.length === 0) return transaction;
    const breaks = blockEmbedBreaks(source, tokens);
    const changes = ChangeSet.of(breaks, newDoc.length);
    const previousHead = transaction.startState.selection.main.head;
    const selection = EditorSelection.create(newSelection.ranges.map((range) => {
      const token = range.empty
        ? tokens.find(({ from, to }) => range.head >= from && range.head <= to)
        : undefined;
      if (!token) return range.map(changes, -1);
      const isAbove = !transaction.docChanged && range.head < previousHead;
      return EditorSelection.cursor(isAbove
        ? changes.mapPos(token.from, -1) - (breaks.some(({ from }) => from === token.from) ? 0 : 1)
        : changes.mapPos(token.to, -1) + 1);
    }), newSelection.mainIndex);
    if (breaks.length === 0 && selection.eq(newSelection)) return transaction;
    return [transaction, { changes, selection, sequential: true }];
  });
}

function isBlankDocument(source: string, tokens: readonly EmbedToken[]): boolean {
  let rest = '';
  let from = 0;
  for (const token of tokens) {
    if (!isBlockEmbed(token.embed)) return false;
    rest += source.slice(from, token.from);
    from = token.to;
  }
  return (rest + source.slice(from)).trim() === '';
}

function readPreview(state: EditorState, focused: boolean): PreviewState {
  const { registry } = state.facet(previewConfig);
  const source = state.doc.toString();
  const tokens = registry.tokens(source);
  return decorate(state, {
    items: previewItems(source, registry),
    tokens,
    focused,
    isBlank: isBlankDocument(source, tokens),
  });
}

const previewField = StateField.define<PreviewState>({
  create: (state) => readPreview(state, false),
  update(preview, transaction) {
    let { focused } = preview;
    for (const effect of transaction.effects) {
      if (effect.is(focusEffect)) focused = effect.value;
    }
    if (transaction.docChanged) return readPreview(transaction.state, focused);
    if (!transaction.selection && focused === preview.focused) return preview;
    return decorate(transaction.state, { ...preview, focused });
  },
  provide: (field) => [
    EditorView.decorations.from(field, (preview) => preview.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).atoms),
  ],
});

/**
 * Draws Markdown formatted in place. Syntax shows only where the selection
 * touches it; the document itself stays plain Markdown.
 */
export function livePreview(registry: EmbedRegistry, placeholder = ''): Extension {
  return [
    previewConfig.of({ registry, placeholder }),
    previewField,
    isolateBlockEmbeds(registry),
    EditorView.focusChangeEffect.of((_state, focusing) => focusEffect.of(focusing)),
  ];
}
