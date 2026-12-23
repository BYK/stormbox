# Markdown Composer

Message bodies are written in Markdown in an editor that formats the text in
place: a `**bold**` span reads as bold, and its markers show only while the
caret or selection touches it. The document stays Markdown source, so nothing
is converted while typing. Rich text editing stays available as a setting.

**Implementation scope**: Vue 3 + Pinia, CodeMirror 6, mdast/micromark.
Extends R-4.2 and R-4.8 in `specs/001-mvp-scope/spec.md`.

## Requirements

| ID / Status | Requirement |
|:--|:--|
| MC-1.1 🟩 Done | Compose shall use the Markdown editor unless the synced `composeEditor` setting is `rich`. Settings shall offer the choice as **Write in Markdown**. |
| MC-1.2 🟩 Done | Neither compose editor shall show a formatting toolbar. The rich text editor keeps its keyboard shortcuts, and Identity signature editing keeps its toolbar. |
| MC-1.3 🟩 Done | Changing the setting during a compose session shall keep the body. If the Markdown editor cannot be loaded, compose shall open the rich text editor. |
| MC-2.1 🟩 Done | The preview and the sent HTML shall come from one parser: CommonMark plus GFM tables, task lists, strikethrough (`~~` only) and autolinks. Raw HTML, indented code, link reference definitions and underlined headings shall stay ordinary text. |
| MC-2.2 🟩 Done | A single newline shall be a line break in the sent HTML. |
| MC-2.3 🟩 Done | The plain-text alternative shall be the Markdown source, with each embed replaced by its own plain text. |
| MC-3.1 🟩 Done | Signatures, quoted messages, inline images and HTML that Markdown cannot express shall be embeds: single units that keep their original HTML through editing, saving and sending. |
| MC-3.2 🟩 Done | An existing draft shall open as Markdown only where rendering that Markdown gives the same HTML back; every other block shall open as an embed. |
| MC-3.3 🟩 Done | A block embed shall always have an editable line above and below it, and typing shall not place text on the embed's own line. |
| MC-3.4 🟩 Done | A quoted message shall offer **Reply inline**, which converts it to a Markdown quote. An embed can be removed. Both shall be undoable. |
| MC-3.5 🟩 Done | Changing the From identity shall replace only the signature embed and its plain text. Undo shall not bring back the previous signature. |
| MC-4.1 🟩 Done | Enter shall continue a list or quote, and on an empty item shall move out one level or leave the block. Tab and Shift+Tab shall nest list items; anywhere else Tab shall move focus. |
| MC-4.2 🟩 Done | Ctrl/Cmd with B, I, E, Shift+X and K shall toggle bold, italic, code and strikethrough and insert a link. |
| MC-4.3 🟩 Done | Pasted HTML shall become Markdown, and a URL pasted over a selection shall link it. Pasted and dropped images shall be inlined and resizable as in R-4.8, without alignment controls; other files shall become attachments. |

## Design

- An embed appears in the source as a private-use token
  (`U+E000 <kind><n> U+E001`). `EmbedRegistry` maps the token to its HTML for
  one editor session. Tokens never reach the draft or the message, and
  delimiters in drafts, received messages and pasted content are removed.
- `src/utils/markdown/` holds the parser setup, HTML rendering, draft import,
  preview decorations and key commands. The editor is a separate chunk loaded
  on the first compose.
- The preview reparses the document on each change and draws decorations from
  the syntax tree.

## Known limits

- `@codemirror/view` is pinned to 6.44.3. Version 6.44.4 loops forever when
  text is typed on a line followed by a block widget.
- Text color, fonts, alignment and text direction have no Markdown form. A
  draft that already uses them keeps them as an embed; writing new ones needs
  the rich text setting.
