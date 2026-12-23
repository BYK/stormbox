import type { Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmAutolinkLiteralFromMarkdown } from 'mdast-util-gfm-autolink-literal';
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';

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

/** The one Markdown dialect: the editor preview and the sent HTML both use it. */
export function parseMarkdown(source: string): Root {
  return fromMarkdown(source, {
    extensions: SYNTAX_EXTENSIONS,
    mdastExtensions: TREE_EXTENSIONS,
  });
}

/** Source offsets of a parsed node. */
export function nodeRange(node: Nodes): { from: number; to: number } {
  return {
    from: node.position?.start.offset ?? 0,
    to: node.position?.end.offset ?? 0,
  };
}
