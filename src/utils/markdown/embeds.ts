import { richTextPlainText, sanitizeRichTextToDOMFragment } from '../rich-text';

/**
 * Content that Markdown cannot express losslessly: signatures, quoted
 * messages, styled HTML and inline images. The Markdown source holds one
 * token per embed; the embed keeps the original HTML that is sent.
 */
export type EmbedKind = 'html' | 'image' | 'quote' | 'signature';

export interface Embed {
  readonly kind: EmbedKind;
  readonly html: string;
  /** Tracked origin the HTML came from (`compose-provenance.ts`). */
  readonly originId?: string;
}

/** Private-use delimiters; they carry no Markdown meaning. */
export const TOKEN_OPEN = '\uE000';
const TOKEN_CLOSE = '\uE001';
const TOKEN_PATTERN = /\uE000([a-z]\d+)\uE001/gu;

export interface EmbedToken {
  id: string;
  embed: Embed;
  from: number;
  to: number;
}

/**
 * Embeds of one editor. Entries are never removed, so undo can bring back
 * a token whose embed was deleted from the text.
 */
export class EmbedRegistry {
  private readonly embeds = new Map<string, Embed>();

  add(embed: Embed): string {
    const id = `${embed.kind[0]}${this.embeds.size + 1}`;
    this.embeds.set(id, embed);
    return `${TOKEN_OPEN}${id}${TOKEN_CLOSE}`;
  }

  get(id: string): Embed | undefined {
    return this.embeds.get(id);
  }

  tokens(source: string, base = 0): EmbedToken[] {
    const tokens: EmbedToken[] = [];
    for (const match of source.matchAll(TOKEN_PATTERN)) {
      const embed = this.embeds.get(match[1]);
      if (!embed) continue;
      const from = base + match.index;
      tokens.push({ id: match[1], embed, from, to: from + match[0].length });
    }
    return tokens;
  }

  blockTokens(source: string): EmbedToken[] {
    return this.tokens(source).filter(({ embed }) => isBlockEmbed(embed));
  }

  /** Removes token delimiters, so text from elsewhere cannot name an embed of this editor. */
  static stripTokens(source: string): string {
    return source.replace(/[\uE000\uE001]/gu, '');
  }

  replaceTokens(source: string, replacement: (embed: Embed) => string): string {
    return source.replace(TOKEN_PATTERN, (token, id: string) => {
      const embed = this.embeds.get(id);
      return embed ? replacement(embed) : token;
    });
  }
}

/** Sanitized HTML from a draft, message or clipboard, without any token delimiters it carries. */
export function foreignFragment(html: string): DocumentFragment {
  const fragment = sanitizeRichTextToDOMFragment(html);
  const holder = document.createElement('template');
  holder.content.append(fragment);
  const clean = EmbedRegistry.stripTokens(holder.innerHTML);
  if (clean === holder.innerHTML) return holder.content;
  return sanitizeRichTextToDOMFragment(clean);
}

export function isBlockEmbed(embed: Embed): boolean {
  return embed.kind !== 'image';
}

/** Line breaks `source` needs so each block embed has a separate line above and below it. */
export function blockEmbedBreaks(
  source: string,
  tokens: readonly EmbedToken[],
): Array<{ from: number; insert: string }> {
  const breaks: Array<{ from: number; insert: string }> = [];
  tokens.forEach(({ from, to }, index) => {
    if (from === 0 || source[from - 1] !== '\n') breaks.push({ from, insert: '\n' });
    const next = tokens[index + 1]?.from;
    if (source[to] !== '\n' || next === to + 1) breaks.push({ from: to, insert: '\n' });
  });
  return breaks;
}

export interface MarkdownSection {
  type: 'markdown';
  source: string;
  from: number;
}

export interface EmbedSection {
  type: 'embed';
  token: EmbedToken;
}

export type DocumentSection = EmbedSection | MarkdownSection;

/**
 * Splits a document at its block embeds. Each Markdown section parses on
 * its own, so an unclosed code fence cannot swallow a signature or quote.
 */
export function documentSections(
  source: string,
  registry: EmbedRegistry,
): DocumentSection[] {
  const sections: DocumentSection[] = [];
  let from = 0;
  const pushMarkdown = (to: number) => {
    if (to > from) sections.push({ type: 'markdown', source: source.slice(from, to), from });
  };
  for (const token of registry.blockTokens(source)) {
    pushMarkdown(token.from);
    sections.push({ type: 'embed', token });
    from = token.to;
  }
  pushMarkdown(source.length);
  return sections;
}

export function htmlPlainText(html: string): string {
  return richTextPlainText(sanitizeRichTextToDOMFragment(html));
}

const plainTextCache = new WeakMap<Embed, string>();

/** Embeds are immutable, so a long quote is parsed once rather than per keystroke. */
export function embedPlainText(embed: Embed): string {
  const cached = plainTextCache.get(embed);
  if (cached !== undefined) return cached;
  const text = readEmbedText(embed);
  plainTextCache.set(embed, text);
  return text;
}

function readEmbedText(embed: Embed): string {
  switch (embed.kind) {
    case 'image': {
      const image = sanitizeRichTextToDOMFragment(embed.html).querySelector('img');
      return `[image: ${image?.getAttribute('alt')?.trim() || 'inline'}]`;
    }
    case 'quote':
      return quotedPlainText(embed.html);
    case 'html':
    case 'signature':
      return htmlPlainText(embed.html);
  }
}

/** Cited blockquotes get `> ` prefixes; a citation header above them does not. */
function quotedPlainText(html: string): string {
  const fragment = sanitizeRichTextToDOMFragment(html);
  const parts: string[] = [];
  const holder = document.createElement('div');
  const flush = () => {
    const text = richTextPlainText(holder).trim();
    if (text) parts.push(text);
    holder.replaceChildren();
  };
  for (const node of Array.from(fragment.childNodes)) {
    if (node.nodeName !== 'BLOCKQUOTE') {
      holder.append(node);
      continue;
    }
    flush();
    const text = richTextPlainText(node).trim();
    if (text) parts.push(text.split('\n').map((line) => `> ${line}`).join('\n'));
  }
  flush();
  return parts.join('\n\n');
}
