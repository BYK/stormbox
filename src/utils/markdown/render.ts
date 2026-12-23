import type { Element, ElementContent, Root as HastRoot } from 'hast';
import { toHtml } from 'hast-util-to-html';
import { newlineToBreak } from 'mdast-util-newline-to-break';
import { toHast } from 'mdast-util-to-hast';

import {
  wrapQuotedContent,
  wrapTrackedOrigin,
} from '../compose-provenance';
import { sanitizeRichTextHtml } from '../rich-text';
import {
  documentSections,
  embedPlainText,
  type DocumentSection,
  type Embed,
  type EmbedRegistry,
} from './embeds';
import { parseMarkdown } from './syntax';
import { joinTextParts, type TextPart } from './text-parts';

/** Presentational attributes: mail clients drop style sheets, and tables need visible cells. */
export const TABLE_ATTRIBUTES = { border: '1', cellpadding: '6', cellspacing: '0' } as const;

export const TASK_UNCHECKED = '\u2610';
export const TASK_CHECKED = '\u2611';

/** A token as it stands in an attribute; URLs are percent-encoded by then. */
const TOKEN_IN_ATTRIBUTE = /(?:\uE000|%EE%80%80)[a-z]\d+(?:\uE001|%EE%80%81)/gu;

const EMPTY_BLOCK = '<div><br></div>';

function visitElements(node: Element | HastRoot, visit: (element: Element) => void): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    visitElements(child, visit);
    visit(child);
  }
}

/** Adapts the default Markdown HTML to what mail clients display. */
function adaptForMail(root: HastRoot): void {
  visitElements(root, (element) => {
    if (element.tagName === 'table') {
      element.properties = { ...element.properties, ...TABLE_ATTRIBUTES };
    }
    if (element.tagName === 'ul' || element.tagName === 'li' || element.tagName === 'code') {
      delete element.properties.className;
    }
    for (const [name, value] of Object.entries(element.properties)) {
      if (typeof value === 'string') element.properties[name] = value.replace(TOKEN_IN_ATTRIBUTE, '');
    }
    element.children = element.children.map((child) =>
      child.type === 'element' && child.tagName === 'input'
        ? { type: 'text', value: child.properties.checked ? TASK_CHECKED : TASK_UNCHECKED }
        : child);
  });
}

/** Images written as Markdown name a remote file, which the preview must not load. */
function showImagesAsSource(root: HastRoot): void {
  visitElements(root, (element) => {
    element.children = element.children.map((child): ElementContent =>
      child.type === 'element' && child.tagName === 'img'
        ? { type: 'text', value: `![${child.properties.alt ?? ''}](${child.properties.src ?? ''})` }
        : child);
  });
}

/**
 * Markdown to sanitized HTML. A single newline is a line break, as in mail.
 * Embed tokens are left in text only, never in an attribute.
 */
export function renderMarkdown(source: string, { isPreview = false } = {}): string {
  const tree = parseMarkdown(source);
  newlineToBreak(tree);
  const html = toHast(tree) as HastRoot;
  adaptForMail(html);
  if (isPreview) showImagesAsSource(html);
  html.children = html.children.filter((node) => node.type !== 'text' || node.value.trim() !== '');
  return sanitizeRichTextHtml(toHtml(html));
}

export function embedHtml(embed: Embed): string {
  switch (embed.kind) {
    case 'html':
    case 'image':
      return embed.html;
    case 'quote':
      return wrapQuotedContent(embed.html);
    case 'signature':
      return embed.originId ? wrapTrackedOrigin(embed.originId, embed.html) : embed.html;
  }
}

export interface MarkdownContent {
  html: string;
  text: string;
  textParts: TextPart[];
}

/** The composer leads an untouched signature or quote with an empty block. */
function startsReply(section: DocumentSection | undefined): boolean {
  return section?.type === 'embed' && section.token.embed.kind !== 'html';
}

/** The message a document sends: rendered HTML, and its Markdown source as plain text. */
export function documentContent(source: string, registry: EmbedRegistry): MarkdownContent {
  const html: string[] = [];
  const textParts: TextPart[] = [];
  const sections = documentSections(source, registry);
  for (const [index, section] of sections.entries()) {
    if (section.type === 'embed') {
      const { embed } = section.token;
      html.push(embedHtml(embed));
      textParts.push({
        text: embedPlainText(embed),
        originId: embed.originId,
        isQuote: embed.kind === 'quote',
      });
      continue;
    }
    // The newline beside a block token separates it from the text.
    const text = section.source.replace(/^\n/u, index > 0 ? '' : '\n').replace(/\n$/u, '');
    if (section.source.trim() === '') {
      if (index === 0 && startsReply(sections[1])) html.push(EMPTY_BLOCK);
    } else {
      html.push(registry.replaceTokens(renderMarkdown(section.source), embedHtml));
    }
    if (index === 0 || text.trim() !== '') {
      textParts.push({ text: registry.replaceTokens(text, embedPlainText) });
    }
  }
  return { html: html.join(''), text: joinTextParts(textParts), textParts };
}

