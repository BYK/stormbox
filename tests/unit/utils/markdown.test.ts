// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest';

import { EmbedRegistry } from '../../../src/utils/markdown/embeds';
import {
  importDraftHtml,
  pastedMarkdown,
  quotedMarkdown,
} from '../../../src/utils/markdown/import-html';
import { documentContent, renderMarkdown } from '../../../src/utils/markdown/render';

describe('renderMarkdown', () => {
  it('renders the mail dialect', () => {
    const html = renderMarkdown([
      'Hi **Ann**, *see* `x < y` and ~~old~~ [docs](https://example.com/a).',
      'Second line',
      '',
      '- one',
      '- [x] two',
    ].join('\n'));
    expect(html).toContain('Hi <strong>Ann</strong>, <em>see</em> <code>x &lt; y</code> and <del>old</del>');
    expect(html).toContain('<a href="https://example.com/a">docs</a>.<br>');
    expect(html).toContain('Second line</p>');
    expect(html).toContain('<li>one</li>');
    expect(html).toContain('<li>\u2611 two</li>');
    expect(html).not.toContain('<input');
  });

  it.each([
    ['a sign-off is not a heading', 'Thanks\n--\nBen', '<p>Thanks<br>--<br>Ben</p>'],
    ['raw HTML stays visible', 'use <div> here', '<p>use &lt;div&gt; here</p>'],
    ['a bracketed label is not a definition', '[note]: read this', '<p>[note]: read this</p>'],
    ['indented text is not code', '    indented', '<p>indented</p>'],
    ['single tildes are literal', 'from ~5 to ~10', '<p>from ~5 to ~10</p>'],
  ])('%s', (_name, source, html) => {
    expect(renderMarkdown(source).replace(/\n/gu, '')).toBe(html);
  });

  it('drops script URLs', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('javascript:');
  });

  it('gives tables visible borders without a style sheet', () => {
    expect(renderMarkdown('| a | b |\n| - | - |\n| 1 | 2 |')).toContain('border="1"');
  });
});

describe('importDraftHtml', () => {
  it.each([
    'Hi **Ann**\nsecond line\n\nnew paragraph',
    '- one\n- two\n  - nested\n\n1. first\n2. second',
    '# Title\n\n> quoted\n> more\n\n```\ncode  here\n  indented\n```',
    'https://example.com/path and [a link](https://example.com)',
    '| a | b |\n| - | :-: |\n| 1 | **2** |',
    'literal \\*stars\\* and 1\\. and \\# hash',
    'before\n\n---\n\nafter',
  ])('round-trips rendered Markdown: %j', (source) => {
    const registry = new EmbedRegistry();
    const html = renderMarkdown(source);
    const imported = importDraftHtml(html, registry);
    expect(registry.tokens(imported)).toHaveLength(0);
    expect(renderMarkdown(imported)).toBe(html);
  });

  it('turns editor line blocks into lines and blank lines into paragraphs', () => {
    expect(importDraftHtml(
      '<div>one</div><div>two</div><div><br></div><div>three</div>',
      new EmbedRegistry(),
    )).toBe('one\ntwo\n\nthree');
  });

  it('keeps styled blocks byte for byte and converts the rest', () => {
    const registry = new EmbedRegistry();
    const styled = '<p style="color: red;">Red</p>';
    const source = importDraftHtml(`<p>Plain <b>bold</b></p>${styled}<p>End</p>`, registry);
    expect(source).toMatch(/^Plain \*\*bold\*\*\n.+\nEnd$/u);
    expect(registry.tokens(source).map(({ embed }) => embed.kind)).toEqual(['html']);
    expect(documentContent(source, registry).html).toContain(styled);
  });

  it('keeps the signature, quote and their wrappers around new text', () => {
    const registry = new EmbedRegistry();
    const signature = '<div data-stormbox-origin="identity-signature"><p>Ben</p></div>';
    const quote = '<div data-stormbox-quoted-content="true" style="display:contents">'
      + '<br><br><div class="moz-cite-prefix">From: Ann<br></div>'
      + '<blockquote type="cite"><table><tbody><tr><td>x</td></tr></tbody></table></blockquote></div>';
    const source = importDraftHtml(`<div><br></div>${signature}${quote}`, registry);
    expect(source.startsWith('\n')).toBe(true);
    const content = documentContent(`Hello **you**${source}`, registry);
    expect(content.html.replace(/display: ?contents;?/u, 'display:contents'))
      .toBe(`<p>Hello <strong>you</strong></p>${signature}${quote}`);
    expect(content.text).toBe('Hello **you**\n\nBen\n\nFrom: Ann\n\n> x');
    expect(documentContent(source, registry).html.startsWith('<div><br></div>')).toBe(true);
  });

  it('recognizes a cited reply in a saved draft', () => {
    const registry = new EmbedRegistry();
    const source = importDraftHtml('<p>Hi</p><blockquote type="cite"><p>old</p></blockquote>', registry);
    expect(registry.tokens(source).map(({ embed }) => embed.kind)).toEqual(['quote']);
  });

  it('holds inline images as tokens and sends the original element', () => {
    const registry = new EmbedRegistry();
    const image = '<img src="data:image/png;base64,iVBORw0KGgo=" alt="Cat" width="120">';
    const source = importDraftHtml(`<p>See ${image} here</p>`, registry);
    expect(registry.tokens(source).map(({ embed }) => embed.kind)).toEqual(['image']);
    const content = documentContent(source, registry);
    expect(content.html).toContain('alt="Cat" width="120"');
    expect(content.text).toBe('See [image: Cat] here');
  });

  it('keeps lines of one paragraph together when any of them is styled', () => {
    const registry = new EmbedRegistry();
    const html = '<div><b>Me</b></div><div style="color: red;">Example</div>';
    const source = importDraftHtml(html, registry);
    expect(registry.tokens(source).map(({ embed }) => embed.html)).toEqual([html]);
    expect(documentContent(source, registry).html).toBe(html);
  });

  it('keeps an address header as text', () => {
    const registry = new EmbedRegistry();
    const source = importDraftHtml(
      '<br><br><div>From: Ann &lt;ann@example.org&gt;<br>Date: 12/22/2026, 10:00<br></div>', registry,
    );
    expect(registry.tokens(source)).toHaveLength(0);
    expect(renderMarkdown(source).replace(/\n/gu, ''))
      .toBe('<p>From: Ann &lt;ann@example.org&gt;<br>Date: 12/22/2026, 10:00</p>');
  });

  it('leaves an editable line above, between and below embeds', () => {
    const registry = new EmbedRegistry();
    const cite = '<blockquote type="cite">x</blockquote>';
    const source = importDraftHtml(`${cite}${cite}`, registry);
    expect(registry.replaceTokens(source, () => 'Q')).toBe('\nQ\n\nQ\n');
  });

  it('parses each side of an embed on its own', () => {
    const registry = new EmbedRegistry();
    const source = importDraftHtml(
      '<div><br></div><div data-stormbox-origin="identity-signature">Ben</div>', registry,
    );
    const { html } = documentContent(`\`\`\`\ncode${source}`, registry);
    expect(html).toContain('<div data-stormbox-origin="identity-signature">Ben</div>');
  });

  it('sends nothing for an empty document', () => {
    expect(documentContent('', new EmbedRegistry())).toMatchObject({ html: '', text: '' });
  });
});

describe('quotedMarkdown', () => {
  it('prefixes the message and leaves the citation header unquoted', () => {
    expect(quotedMarkdown(
      '<br><br><div>From: Ann<br>Subject: Hi<br></div><blockquote type="cite"><p>one</p><p>two <b>x</b></p></blockquote>',
      new EmbedRegistry(),
    )).toBe('From: Ann\nSubject: Hi\n\n> one\n>\n> two **x**');
  });

  it('reads layout tables as text', () => {
    const markdown = quotedMarkdown(
      '<blockquote><table><tbody><tr><td>Deal</td></tr><tr><td>Buy</td></tr></tbody></table></blockquote>',
      new EmbedRegistry(),
    );
    expect(markdown).toBe('> Deal\n> Buy');
  });
});

describe('pastedMarkdown', () => {
  it('keeps structure and ignores unformatted fragments', () => {
    const registry = new EmbedRegistry();
    expect(pastedMarkdown('<p>A <a href="https://example.com">link</a></p>', registry))
      .toBe('A [link](https://example.com)');
    expect(pastedMarkdown('<span style="color:red">just text</span>', registry)).toBeNull();
  });
});
