import { fromDom } from 'hast-util-from-dom';
import type { Nodes as HastNodes } from 'hast';
import { toMdast } from 'hast-util-to-mdast';
import type { BlockContent, Blockquote, Link, Nodes, PhrasingContent } from 'mdast';
import { gfmAutolinkLiteralToMarkdown } from 'mdast-util-gfm-autolink-literal';
import { gfmStrikethroughToMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableToMarkdown } from 'mdast-util-gfm-table';
import { gfmTaskListItemToMarkdown } from 'mdast-util-gfm-task-list-item';
import { defaultHandlers, toMarkdown, type Handle } from 'mdast-util-to-markdown';

import {
  QUOTED_CONTENT_BOUNDARY_ATTRIBUTE,
  TRACKED_ORIGIN_ATTRIBUTE,
  TRACKED_ORIGIN_TOUCHED_ATTRIBUTE,
} from '../compose-provenance';
import { richTextPlainText, sanitizeRichTextToDOMFragment } from '../rich-text';
import { blockEmbedBreaks, foreignFragment, type Embed, type EmbedRegistry } from './embeds';
import { renderMarkdown, TABLE_ATTRIBUTES } from './render';

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CENTER', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY',
  'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

const EQUIVALENT_TAGS: Record<string, string> = {
  B: 'STRONG', I: 'EM', S: 'DEL', STRIKE: 'DEL',
};

const LOCAL_IMAGE = /^(?:blob|cid|data):/iu;
const BARE_URL = /^https?:\/\/[^\s<>()[\]*_~`\\]*[\w/]$/u;
const BARE_URL_NEIGHBOR = /^\s?$/u;

/** Elements whose meaning Markdown can carry over from a pasted fragment. */
const FORMATTED_PASTE = 'a[href],strong,b,em,i,del,s,strike,ul,ol,h1,h2,h3,h4,h5,h6,table,blockquote,pre,code,hr';

const linkHandler: Handle = (node: Link, parent, state, info) => {
  const [child] = node.children;
  const isBare = node.children.length === 1 && !node.title
    && child.type === 'text' && child.value === node.url && BARE_URL.test(node.url)
    && BARE_URL_NEIGHBOR.test(info.before) && BARE_URL_NEIGHBOR.test(info.after);
  return isBare ? node.url : defaultHandlers.link(node, parent, state, info);
};

/** Line breaks are plain newlines; headings and table cells cannot hold one. */
const breakHandler: Handle = (_node, parent) => (parent?.type === 'paragraph' ? '\n' : ' ');

interface SerializeOptions {
  /** Uses the other list markers, which start a new list right after a list. */
  usesOtherMarkers?: boolean;
}

function serialize(tree: Nodes, { usesOtherMarkers = false }: SerializeOptions = {}): string {
  return toMarkdown(tree, {
    bullet: usesOtherMarkers ? '*' : '-',
    bulletOrdered: usesOtherMarkers ? ')' : '.',
    emphasis: '*',
    fences: true,
    listItemIndent: 'one',
    rule: '-',
    handlers: { break: breakHandler, link: linkHandler },
    extensions: [
      gfmAutolinkLiteralToMarkdown(),
      gfmStrikethroughToMarkdown(),
      gfmTableToMarkdown({ tablePipeAlign: false }),
      gfmTaskListItemToMarkdown(),
    ],
  }).trimEnd();
}

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === Node.ELEMENT_NODE;
}

function isBlock(node: Node): boolean {
  return isElement(node) && BLOCK_TAGS.has(node.tagName);
}

function isPlainDiv(node: Node): node is HTMLElement {
  return isElement(node) && node.tagName === 'DIV'
    && Array.from(node.attributes).every(({ name, value }) => name === 'dir' && value !== 'rtl');
}

/** A `<div>` that holds one line of text, whatever its styling. */
function isLineDiv(node: Node): node is HTMLElement {
  return isElement(node) && node.tagName === 'DIV' && !node.querySelector([...BLOCK_TAGS].join(','));
}

function isBlank(nodes: readonly Node[]): boolean {
  return nodes.every((node) =>
    (node.textContent ?? '').trim() === ''
    && !(isElement(node) && (node.tagName === 'IMG' || node.querySelector('img'))));
}

function outerHtml(nodes: readonly Node[]): string {
  const holder = document.createElement('div');
  for (const node of nodes) holder.append(node.cloneNode(true));
  return holder.innerHTML;
}

/** Swaps images that live in the draft itself for tokens Markdown text can hold. */
function tokenizeLocalImages(root: HTMLElement, registry: EmbedRegistry): void {
  for (const image of Array.from(root.querySelectorAll('img'))) {
    if (!LOCAL_IMAGE.test(image.getAttribute('src') ?? '')) continue;
    image.replaceWith(registry.add({ kind: 'image', html: image.outerHTML }));
  }
}

/** Moves spaces out of the edges of bold, italic and struck text, where Markdown cannot have them. */
function hoistEdgeSpaces(root: HTMLElement): void {
  const spans = Array.from(root.querySelectorAll('strong,b,em,i,del,s,strike')).reverse();
  for (const span of spans) {
    const { firstChild, lastChild } = span;
    if (firstChild?.nodeType === Node.TEXT_NODE) {
      const space = /^\s+/u.exec(firstChild.nodeValue ?? '')?.[0];
      if (space) {
        firstChild.nodeValue = firstChild.nodeValue!.slice(space.length);
        span.before(space);
      }
    }
    if (lastChild?.nodeType === Node.TEXT_NODE) {
      const space = /\s+$/u.exec(lastChild.nodeValue ?? '')?.[0];
      if (space) {
        lastChild.nodeValue = lastChild.nodeValue!.slice(0, -space.length);
        span.after(space);
      }
    }
    if (!span.firstElementChild && !span.textContent) span.remove();
  }
  root.normalize();
}

const BLOCK_EDGE = [...BLOCK_TAGS].join('|');
const SPACE_AT_BLOCK_EDGE = new RegExp(
  `(?:<BR>|[ \\t\\n])*(</?(?:${BLOCK_EDGE})(?: [^>]*)?>)[ \\t\\n]*`,
  'gu',
);

function escapeText(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function canonicalNode(node: Node, preformatted: boolean): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = escapeText(node.nodeValue ?? '');
    return preformatted ? text.replace(/\n/gu, '\u2028') : text.replace(/[ \t\n]+/gu, ' ');
  }
  if (!isElement(node)) return '';
  const tag = EQUIVALENT_TAGS[node.tagName] ?? node.tagName;
  if (tag === 'BR') return '<BR>';
  const attributes = Array.from(node.attributes)
    .filter(({ name, value }) => !(
      (name === 'dir' && value !== 'rtl')
      || (tag === 'A' && (name === 'rel' || name === 'target'))
      || (tag === 'OL' && name === 'start' && value === '1')
      || (tag === 'TABLE' && name in TABLE_ATTRIBUTES)))
    .map(({ name, value }) => ` ${name}="${escapeText(value)}"`)
    .sort()
    .join('');
  const children = Array.from(node.childNodes)
    .map((child) => canonicalNode(child, preformatted || tag === 'PRE'))
    .join('');
  return `<${tag}${attributes}>${children}</${tag}>`;
}

/** A spelling-independent form, so equal strings mean equal rendering. */
function canonicalHtml(root: ParentNode): string {
  return Array.from(root.childNodes)
    .map((node) => canonicalNode(node, false))
    .join('')
    .replace(/ *<BR> */gu, '<BR>')
    .replace(SPACE_AT_BLOCK_EDGE, '$1')
    .trim();
}

function convertElement(element: HTMLElement, options?: SerializeOptions): string {
  const holder = document.createElement('div');
  holder.append(element);
  const tree = fromDom(holder) as HastNodes;
  return serialize(toMdast(tree) as Nodes, options);
}

/** Markdown for `element`, or null when Markdown would change how it renders. */
function losslessMarkdown(
  element: HTMLElement,
  registry: EmbedRegistry,
  options?: SerializeOptions,
): string | null {
  const copy = element.cloneNode(true) as HTMLElement;
  tokenizeLocalImages(copy, registry);
  const holder = document.createElement('div');
  holder.append(copy);
  hoistEdgeSpaces(holder);
  const expected = canonicalHtml(holder);
  const markdown = convertElement(copy, options);
  const rendered = canonicalHtml(sanitizeRichTextToDOMFragment(renderMarkdown(markdown)));
  return rendered === expected ? markdown : null;
}

interface Chunk {
  type: 'embed' | 'markdown';
  source: string;
  /** Set for a list: its tag and which markers it uses. */
  list?: { tag: string; usesOtherMarkers: boolean };
}

class HtmlImporter {
  readonly chunks: Chunk[] = [];
  private lines: Node[][] = [];
  private lineOpen = false;

  constructor(private readonly registry: EmbedRegistry) {}

  importChildren(parent: ParentNode): void {
    for (const node of Array.from(parent.childNodes)) this.importNode(node);
  }

  finish(): void {
    this.flushLines();
  }

  private importNode(node: Node): void {
    if (isElement(node) && this.importMarked(node)) return;
    if (isPlainDiv(node)) {
      this.lineOpen = false;
      if (Array.from(node.childNodes).some(isBlock)) {
        this.importChildren(node);
      } else {
        this.importInline(Array.from(node.childNodes));
      }
      this.lineOpen = false;
      return;
    }
    if (isLineDiv(node)) {
      this.lineOpen = false;
      this.importInline([node]);
      this.lineOpen = false;
      return;
    }
    if (isBlock(node)) {
      this.importBlock(node as HTMLElement);
      return;
    }
    if (node.nodeType === Node.TEXT_NODE && !this.lineOpen
        && /^[ \t\n]*$/u.test(node.nodeValue ?? '')) return;
    if (node.nodeType === Node.TEXT_NODE || isElement(node)) this.importInline([node]);
  }

  /** Signature, quote and cited-reply wrappers stay as embeds. */
  private importMarked(element: HTMLElement): boolean {
    const originId = element.getAttribute(TRACKED_ORIGIN_ATTRIBUTE);
    if (originId) {
      if (element.getAttribute(TRACKED_ORIGIN_TOUCHED_ATTRIBUTE) === 'true') {
        this.flushLines();
        this.importChildren(element);
        this.flushLines();
      } else {
        this.addEmbed({ kind: 'signature', html: element.innerHTML, originId });
      }
      return true;
    }
    if (element.hasAttribute(QUOTED_CONTENT_BOUNDARY_ATTRIBUTE)) {
      this.addEmbed({ kind: 'quote', html: element.innerHTML });
      return true;
    }
    if (element.tagName === 'BLOCKQUOTE' && element.getAttribute('type') === 'cite') {
      this.addEmbed({ kind: 'quote', html: element.outerHTML });
      return true;
    }
    return false;
  }

  private importInline(nodes: readonly Node[]): void {
    if (!this.lineOpen) {
      this.lines.push([]);
      this.lineOpen = true;
    }
    for (const node of nodes) {
      if (node.nodeName === 'BR') {
        this.lines.push([]);
      } else {
        this.lines.at(-1)!.push(node);
      }
    }
    // A trailing <br> ends its line rather than starting another.
    if (nodes.at(-1)?.nodeName === 'BR' && this.lines.at(-1)!.length === 0) {
      this.lines.pop();
      this.lineOpen = false;
    }
  }

  private flushLines(): void {
    const { lines } = this;
    this.lines = [];
    this.lineOpen = false;
    let paragraph: Node[][] = [];
    const flushParagraph = () => {
      if (paragraph.length > 0) this.importParagraph(paragraph);
      paragraph = [];
    };
    for (const line of lines) {
      if (isBlank(line)) flushParagraph();
      else paragraph.push(line);
    }
    flushParagraph();
  }

  private importParagraph(lines: Node[][]): void {
    const element = document.createElement('p');
    lines.forEach((line, index) => {
      if (index > 0) element.append(document.createElement('br'));
      element.append(...line.map((node) => node.cloneNode(true)));
    });
    const source = losslessMarkdown(element, this.registry);
    if (source !== null) {
      this.chunks.push({ type: 'markdown', source });
    } else {
      this.addEmbed({
        kind: 'html',
        html: lines
          .map((line) => (line.length === 1 && isBlock(line[0])
            ? outerHtml(line)
            : `<div>${outerHtml(line)}</div>`))
          .join(''),
      });
    }
  }

  private importBlock(element: HTMLElement): void {
    this.flushLines();
    if (element.tagName === 'P' && isBlank([element])) return;
    // Two lists in a row would read as one if they shared a marker.
    const above = this.chunks.at(-1)?.list;
    const { tagName: tag } = element;
    const usesOtherMarkers = above?.tag === tag && !above.usesOtherMarkers;
    const source = losslessMarkdown(element, this.registry, { usesOtherMarkers });
    if (source === null) {
      this.addEmbed({ kind: 'html', html: element.outerHTML });
      return;
    }
    const isList = tag === 'UL' || tag === 'OL';
    this.chunks.push({
      type: 'markdown',
      source,
      ...(isList ? { list: { tag, usesOtherMarkers } } : {}),
    });
  }

  private addEmbed(embed: Embed): void {
    this.flushLines();
    this.chunks.push({ type: 'embed', source: this.registry.add(embed) });
  }
}

/**
 * Editable source for a draft's HTML. Blocks that Markdown reproduces
 * exactly become text; every other block becomes an embed, so opening a
 * draft never changes what it sends.
 */
export function importDraftHtml(html: string, registry: EmbedRegistry): string {
  const importer = new HtmlImporter(registry);
  importer.importChildren(foreignFragment(html));
  importer.finish();
  const source = importer.chunks.reduce((text, chunk, index, chunks) => {
    if (index === 0) return chunk.source;
    const isText = chunk.type === 'markdown' && chunks[index - 1].type === 'markdown';
    return `${text}${isText ? '\n\n' : '\n'}${chunk.source}`;
  }, '');
  let isolated = source;
  for (const { from, insert } of blockEmbedBreaks(source, registry.blockTokens(source)).reverse()) {
    isolated = isolated.slice(0, from) + insert + isolated.slice(from);
  }
  return isolated;
}

/** Markdown for `html`, keeping its structure and dropping its styling. */
export function approximateMarkdown(html: string, registry: EmbedRegistry): string {
  const holder = document.createElement('div');
  holder.append(foreignFragment(html));
  tokenizeLocalImages(holder, registry);
  for (const image of Array.from(holder.querySelectorAll('img'))) {
    image.replaceWith(image.alt.trim());
  }
  hoistEdgeSpaces(holder);
  return convertElement(holder).trim();
}

function quoteOfText(text: string): Blockquote {
  const paragraphs = text.trim().split(/\n[ \t]*\n+/u);
  return {
    type: 'blockquote',
    children: paragraphs.map((paragraph): BlockContent => ({
      type: 'paragraph',
      children: paragraph.split('\n').flatMap((line, index): PhrasingContent[] => [
        ...(index > 0 ? [{ type: 'break' } as const] : []),
        { type: 'text', value: line.trim() },
      ]),
    })),
  };
}

/** `>`-quoted Markdown for a quoted message, ready for inline replies. */
export function quotedMarkdown(html: string, registry: EmbedRegistry): string {
  const fragment = foreignFragment(html);
  const usesLayoutTables = fragment.querySelector('table') !== null;
  const parts: string[] = [];
  let header = document.createElement('div');
  const flushHeader = () => {
    if (!isBlank([header])) parts.push(approximateMarkdown(header.innerHTML, registry));
    header = document.createElement('div');
  };
  for (const node of Array.from(fragment.childNodes)) {
    if (!isElement(node) || node.tagName !== 'BLOCKQUOTE') {
      header.append(node);
      continue;
    }
    flushHeader();
    if (!isBlank([node])) {
      parts.push(usesLayoutTables
        ? serialize(quoteOfText(richTextPlainText(node)))
        : approximateMarkdown(`<blockquote>${node.innerHTML}</blockquote>`, registry));
    }
  }
  flushHeader();
  return parts.join('\n\n');
}

/** Markdown for clipboard HTML, or null when it carries no formatting worth keeping. */
export function pastedMarkdown(html: string, registry: EmbedRegistry): string | null {
  const holder = document.createElement('div');
  holder.append(foreignFragment(html));
  // Google Docs wraps the whole clipboard in a non-bold <b>.
  for (const wrapper of Array.from(holder.querySelectorAll<HTMLElement>('b[style]'))) {
    if (wrapper.style.fontWeight === 'normal') wrapper.replaceWith(...Array.from(wrapper.childNodes));
  }
  if (!holder.querySelector(FORMATTED_PASTE)) return null;
  return approximateMarkdown(holder.innerHTML, registry) || null;
}
