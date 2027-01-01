import type { Link, Nodes, Root, Text } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmAutolinkLiteralFromMarkdown } from 'mdast-util-gfm-autolink-literal';
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';

import { TOKEN_OPEN } from './embeds';

/**
 * CommonMark constructs that would drop or restyle ordinary mail text.
 * Raw HTML and link definitions would vanish from the message, a `--`
 * sign-off would turn the line above it into a heading, and indented text
 * would become code.
 */
const DISABLED_CONSTRUCTS = [
  'codeIndented',
  'definition',
  'htmlFlow',
  'htmlText',
  'setextUnderline',
];

const SYNTAX_EXTENSIONS = [
  gfmAutolinkLiteral(),
  gfmStrikethrough({ singleTilde: false }),
  gfmTable(),
  gfmTaskListItem(),
  { disable: { null: DISABLED_CONSTRUCTS } },
];

const TREE_EXTENSIONS = [
  // Its tree transform would link escaped text and add nodes without offsets;
  // the tokenizer already finds every literal URL and address.
  { ...gfmAutolinkLiteralFromMarkdown(), transforms: [] },
  gfmStrikethroughFromMarkdown(),
  gfmTableFromMarkdown(),
  gfmTaskListItemFromMarkdown(),
];

/** A literal URL runs until whitespace; an inline image pasted after it is not part of it. */
function endLinksAtTokens(node: Nodes, source: string): void {
  if (!('children' in node)) return;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index];
    const isLiteral = child.type === 'link' && !/[[<]/u.test(source[nodeRange(child).from]);
    const at = isLiteral ? source.slice(nodeRange(child).from, nodeRange(child).to).indexOf(TOKEN_OPEN) : -1;
    if (at < 0) {
      endLinksAtTokens(child, source);
      continue;
    }
    const { from, to } = nodeRange(child);
    const { start, end } = child.position!;
    const middle = { line: start.line, column: start.column + at, offset: from + at };
    const text = (value: string, position: Text['position']): Text => ({ type: 'text', value, position });
    const link = child as Link;
    link.url = link.url.slice(0, link.url.indexOf(TOKEN_OPEN));
    link.position = { start, end: middle };
    link.children = [text(source.slice(from, from + at), link.position)];
    const rest = text(source.slice(from + at, to), { start: middle, end });
    (node.children as Nodes[]).splice(index + 1, 0, rest);
  }
}

/** The one Markdown dialect: the editor preview and the sent HTML both use it. */
export function parseMarkdown(source: string): Root {
  const tree = fromMarkdown(source, {
    extensions: SYNTAX_EXTENSIONS,
    mdastExtensions: TREE_EXTENSIONS,
  });
  if (source.includes(TOKEN_OPEN)) endLinksAtTokens(tree, source);
  return tree;
}

/** Source offsets of a parsed node. */
export function nodeRange(node: Nodes): { from: number; to: number } {
  return {
    from: node.position?.start.offset ?? 0,
    to: node.position?.end.offset ?? 0,
  };
}
