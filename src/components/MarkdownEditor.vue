<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { history, historyKeymap, redo, standardKeymap } from '@codemirror/commands';
import { Annotation, EditorState, Transaction, type ChangeSpec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

import {
  INLINE_IMAGE_STYLE,
  inlineRasterDataUrl,
  transferFiles,
  type PastedEditorFile,
} from '../utils/editor-images';
import { linkDestination, LONE_URL, markdownKeymap } from '../utils/markdown/commands';
import { embedPlainText, EmbedRegistry } from '../utils/markdown/embeds';
import { importDraftHtml, pastedMarkdown } from '../utils/markdown/import-html';
import { livePreview } from '../utils/markdown/live-preview';
import { documentContent, type MarkdownContent } from '../utils/markdown/render';
import { SCRIPTED_PASTE_EVENT, scriptedPasteDetail } from '../utils/scripted-paste';

/**
 * Message body editor whose document is Markdown source. It takes and
 * returns the same HTML as `RichTextEditor`, so the composer can use either.
 */

// `RichTextEditor` props that do not apply here must not reach the DOM.
defineOptions({ inheritAttrs: false });

const PLACEHOLDER = 'Write in Markdown: **bold**, *italic*, - list, > quote';

/** Marks changes made by the composer rather than the user. */
const externalChange = Annotation.define<boolean>();

const props = withDefaults(
  defineProps<{
    accessibleLabel?: string;
    allowFiles?: boolean;
    contentKey?: string | number;
    initialHtml?: string;
  }>(),
  {
    accessibleLabel: 'Markdown editor',
    allowFiles: true,
    contentKey: 'default',
    initialHtml: '',
  },
);

const emit = defineEmits<{
  update: [MarkdownContent];
  'paste-files': [PastedEditorFile[]];
}>();

const hostEl = ref<HTMLElement | null>(null);

let view: EditorView | null = null;
let registry = new EmbedRegistry();
let lastCopy: { source: string; text: string } | null = null;
let scriptedBaseline: string | null = null;

/** Windows clipboards use CRLF. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/gu, '\n');
}

function getContent(): MarkdownContent {
  return documentContent(view?.state.doc.toString() ?? '', registry);
}

function createState(html: string): EditorState {
  registry = new EmbedRegistry();
  lastCopy = null;
  scriptedBaseline = null;
  const embeds = registry;
  return EditorState.create({
    doc: importDraftHtml(html, embeds),
    extensions: [
      history(),
      keymap.of([
        ...markdownKeymap,
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        ...historyKeymap,
        ...standardKeymap,
      ]),
      livePreview(embeds, PLACEHOLDER),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        class: 'editor',
        'aria-label': props.accessibleLabel,
        autocapitalize: 'sentences',
        autocorrect: 'on',
        spellcheck: 'true',
      }),
      // Tokens mean something only here: other apps get the embed's text, and
      // pasting that text back restores the token.
      EditorView.clipboardOutputFilter.of((source) => {
        const text = embeds.replaceTokens(source, embedPlainText);
        lastCopy = { source, text };
        return text;
      }),
      EditorView.clipboardInputFilter.of((input) => {
        const text = normalizeNewlines(input);
        return text === lastCopy?.text ? lastCopy.source : EmbedRegistry.stripTokens(text);
      }),
      EditorView.domEventHandlers({
        drop: handleDrop,
        paste: handlePaste,
        [SCRIPTED_PASTE_EVENT]: handleScriptedPaste,
      }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        if (update.transactions.some((transaction) => transaction.annotation(externalChange))) return;
        emit('update', getContent());
      }),
    ],
  });
}

function setContent(html: string): void {
  view?.setState(createState(html));
}

/**
 * Applies a new version of one tracked origin (the identity signature) and
 * leaves the text around it alone.
 */
function updateTrackedContent(originId: string, html: string): void {
  if (!view) return;
  const { state } = view;
  const source = state.doc.toString();
  const current = registry.tokens(source).find(({ embed }) => embed.originId === originId);
  const incoming = new EmbedRegistry();
  const next = incoming.tokens(importDraftHtml(html, incoming))
    .find(({ embed }) => embed.originId === originId)?.embed;
  let changes: ChangeSpec | null = null;
  if (current) {
    changes = {
      from: current.from,
      to: current.to,
      insert: next ? registry.add(next) : '',
    };
  } else if (next) {
    const quote = registry.tokens(source).find(({ embed }) => embed.kind === 'quote');
    const token = registry.add(next);
    changes = quote
      ? { from: quote.from, insert: `${token}\n` }
      : { from: source.length, insert: `\n${token}` };
  }
  if (!changes) return;
  // Undo must not bring back the signature of another sender.
  view.dispatch({
    changes,
    annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
  });
}

function insertText(text: string, userEvent = 'input.paste'): void {
  if (!view) return;
  view.dispatch(view.state.replaceSelection(text), { userEvent, scrollIntoView: true });
}

function pasteText(input: string): void {
  if (!view) return;
  const text = normalizeNewlines(EmbedRegistry.stripTokens(input));
  const { from, to, empty } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  const url = text.trim();
  if (!empty && selected.trim() && !selected.includes('\n') && LONE_URL.test(url)) {
    insertText(`[${selected}](${linkDestination(url)})`);
  } else {
    insertText(text);
  }
}

async function insertFiles(files: readonly File[]): Promise<void> {
  const classified: PastedEditorFile[] = [];
  for (const file of files) {
    const dataUrl = await inlineRasterDataUrl(file);
    if (dataUrl) {
      const image = document.createElement('img');
      image.src = dataUrl;
      image.alt = file.name;
      image.setAttribute('style', INLINE_IMAGE_STYLE);
      insertText(registry.add({ kind: 'image', html: image.outerHTML }));
    }
    classified.push({ file, kind: dataUrl ? 'inline' : 'attachment' });
  }
  emit('paste-files', classified);
}

function handlePaste(event: ClipboardEvent): boolean {
  const { clipboardData } = event;
  const files = transferFiles(clipboardData);
  const text = clipboardData?.getData('text/plain') ?? '';
  if (files.length > 0) {
    if (text) pasteText(text);
    if (props.allowFiles) void insertFiles(files);
    return true;
  }
  if (text && normalizeNewlines(text) === lastCopy?.text) return false;
  if (LONE_URL.test(text.trim())) {
    pasteText(text);
    return true;
  }
  const markdown = pastedMarkdown(clipboardData?.getData('text/html') ?? '', registry);
  if (markdown === null) return false;
  insertText(markdown);
  return true;
}

function handleDrop(event: DragEvent, target: EditorView): boolean {
  const files = transferFiles(event.dataTransfer);
  if (files.length === 0) return false;
  if (props.allowFiles) {
    const at = target.posAtCoords({ x: event.clientX, y: event.clientY });
    if (at !== null) target.dispatch({ selection: { anchor: at } });
    void insertFiles(files);
  }
  return true;
}

/** Selection changes reach CodeMirror in a later event, so scripts are read from the DOM. */
function adoptDomSelection(): void {
  const selection = window.getSelection();
  if (!view || !selection?.anchorNode || !selection.focusNode) return;
  if (!view.contentDOM.contains(selection.anchorNode)
      || !view.contentDOM.contains(selection.focusNode)) return;
  view.dispatch({
    selection: {
      anchor: view.posAtDOM(selection.anchorNode, selection.anchorOffset),
      head: view.posAtDOM(selection.focusNode, selection.focusOffset),
    },
  });
}

function handleScriptedPaste(event: Event): void {
  const detail = scriptedPasteDetail(event);
  if (!detail || !view) return;
  if (detail.restore) {
    if (scriptedBaseline !== null) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: scriptedBaseline },
      });
    }
    scriptedBaseline = null;
    return;
  }
  scriptedBaseline ??= view.state.doc.toString();
  if (detail.files?.length) {
    if (props.allowFiles) void insertFiles(detail.files);
    return;
  }
  if (!detail.text) return;
  if (LONE_URL.test(detail.text)) adoptDomSelection();
  pasteText(detail.text);
}

function focus(): void {
  view?.focus();
}

watch(() => props.contentKey, () => setContent(props.initialHtml), { flush: 'post' });

onMounted(() => {
  view = new EditorView({ parent: hostEl.value!, state: createState(props.initialHtml) });
});

onBeforeUnmount(() => {
  view?.destroy();
  view = null;
});

defineExpose({ focus, getContent, setContent, updateTrackedContent });
</script>

<template>
  <div class="rich-text-editor markdown-editor">
    <!-- Firefox puts scrollable boxes in the Tab sequence; the body inside
         is the stop, not its scroller. -->
    <div
      ref="hostEl"
      class="markdown-editor__scroller"
      tabindex="-1"
    />
  </div>
</template>

<style scoped>
.markdown-editor {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.markdown-editor__scroller {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  padding: 8px;
  overflow-y: auto;
  border: 1px solid var(--control-border, #d6d9e2);
  border-radius: 8px;
}
.markdown-editor :deep(.cm-editor) {
  flex: 1 0 auto;
  outline: none;
}
.markdown-editor :deep(.cm-scroller) {
  flex: 1;
  overflow: visible;
  font-family: inherit;
  line-height: 1.5;
}
.markdown-editor :deep(.cm-content) {
  min-width: 0;
  padding: 0;
  caret-color: var(--text);
  font-size: 14px;
}
.markdown-editor :deep(.cm-line) {
  padding: 0 2px;
}

.markdown-editor :deep(.md-placeholder) {
  color: var(--muted);
  pointer-events: none;
}
.markdown-editor :deep(.md-marker) {
  color: var(--muted);
  font-weight: 400;
}
.markdown-editor :deep(.md-strong) { font-weight: 700; }
.markdown-editor :deep(.md-emphasis) { font-style: italic; }
.markdown-editor :deep(.md-delete) { text-decoration: line-through; }
.markdown-editor :deep(.md-link) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.markdown-editor :deep(.md-image) { color: var(--muted); }
.markdown-editor :deep(.md-code),
.markdown-editor :deep(.md-code-block),
.markdown-editor :deep(.md-table-source) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.92em;
}
.markdown-editor :deep(.md-code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--text) 9%, transparent);
}
.markdown-editor :deep(.md-code-block) {
  padding-inline: 10px;
  background: color-mix(in srgb, var(--text) 6%, transparent);
}
.markdown-editor :deep(.md-fence) { color: var(--muted); }
.markdown-editor :deep(.md-heading) {
  font-weight: 700;
  line-height: 1.35;
}
.markdown-editor :deep(.md-heading-1) { font-size: 1.6em; }
.markdown-editor :deep(.md-heading-2) { font-size: 1.35em; }
.markdown-editor :deep(.md-heading-3) { font-size: 1.15em; }
.markdown-editor :deep(.md-quote) {
  padding-inline-start: 10px;
  border-inline-start: 2px solid rgb(114, 159, 207);
}
.markdown-editor :deep(.md-quote-2) { padding-inline-start: 20px; }
.markdown-editor :deep(.md-quote-3) { padding-inline-start: 30px; }
.markdown-editor :deep(.md-lazy) { padding-inline-start: 1.1em; }
/* Fixed-width spaces keep nested items visibly indented in any font. */
.markdown-editor :deep(.md-indent) { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.markdown-editor :deep(.md-list-marker),
.markdown-editor :deep(.md-glyph) {
  color: var(--muted);
}
.markdown-editor :deep(.md-glyph--bullet),
.markdown-editor :deep(.md-glyph--number),
.markdown-editor :deep(.md-glyph--task) {
  display: inline-block;
  padding-inline-end: 0.45em;
}
.markdown-editor :deep(.md-glyph--rule) {
  display: inline-block;
  width: 100%;
  border-top: 1px solid var(--border);
  vertical-align: middle;
}
.markdown-editor :deep(.md-table) {
  padding: 4px 2px;
  overflow-x: auto;
  cursor: text;
}
.markdown-editor :deep(.md-table table) { border-color: var(--border); }

.markdown-editor :deep(img) {
  max-width: 100%;
  height: auto;
}
.markdown-editor :deep(.md-embed-image) {
  position: relative;
  display: inline-block;
  max-width: 100%;
  vertical-align: bottom;
}
.markdown-editor :deep(.md-embed-image__resize) {
  position: absolute;
  inset-block-end: 0;
  inset-inline-end: 0;
  width: 14px;
  height: 14px;
  border: 2px solid var(--panel, #fff);
  border-radius: 4px;
  background: var(--accent);
  cursor: nwse-resize;
  opacity: 0;
  touch-action: none;
}
.markdown-editor :deep(.md-embed-image:hover .md-embed-image__resize) { opacity: 1; }
@media (hover: none) {
  .markdown-editor :deep(.md-embed-image__resize) { opacity: 1; }
}

.markdown-editor :deep(.md-embed) {
  position: relative;
  padding: 6px 2px;
}
.markdown-editor :deep(.md-embed__actions) {
  position: absolute;
  z-index: 1;
  inset-block-start: 2px;
  inset-inline-end: 0;
  display: flex;
  gap: 4px;
  opacity: 0;
}
.markdown-editor :deep(.md-embed:hover .md-embed__actions),
.markdown-editor :deep(.md-embed:focus-within .md-embed__actions),
.markdown-editor :deep(.md-embed--quote .md-embed__actions) {
  opacity: 1;
}
.markdown-editor :deep(.md-embed--quote .md-embed__actions) {
  position: static;
  justify-content: flex-end;
}
@media (hover: none) {
  .markdown-editor :deep(.md-embed__actions) { opacity: 1; }
}
.markdown-editor :deep(.md-embed__action) {
  padding: 2px 8px;
  border: 1px solid var(--control-border, #d6d9e2);
  border-radius: 6px;
  background: var(--panel, #fff);
  color: var(--text);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}
.markdown-editor :deep(.md-embed__action:hover),
.markdown-editor :deep(.md-embed__action:focus-visible) {
  border-color: var(--accent);
  outline: none;
}
.markdown-editor :deep(.md-embed blockquote) {
  margin: 1ex 0;
  padding: 0.4ex 1ex;
  border-inline-start: 2px solid rgb(114, 159, 207);
}
</style>
