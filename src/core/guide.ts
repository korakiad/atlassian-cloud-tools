// The format guide an agent reads before it writes a body (operation getContentFormatGuide).
// It describes what the converter in adf/ accepts and produces; when the converter changes, this text changes with it.

const BLOCKS = `## Block elements

| Element | HTML |
|---|---|
| Heading | \`<h1>\` … \`<h6>\` |
| Paragraph | \`<p>text</p>\` |
| Bullet list | \`<ul><li><p>item</p></li></ul>\` (text straight inside \`<li>\` is fine) |
| Numbered list | \`<ol start="1"><li><p>item</p></li></ol>\` |
| Task list | \`<ul data-type="task-list"><li data-type="task-item"><input type="checkbox" checked> Done</li><li data-type="task-item"><input type="checkbox"> Open</li></ul>\` |
| Decision list | \`<ul data-type="decision-list"><li data-type="decision-item" data-state="DECIDED">Decision</li></ul>\` (state DECIDED or UNDECIDED) |
| Table | \`<table><thead><tr><th><p>Head</p></th></tr></thead><tbody><tr><td><p>Cell</p></td></tr></tbody></table>\`; \`rowspan\` / \`colspan\`, \`data-colwidth="120,240"\`, \`data-background="#DEEBFF"\` on cells; \`data-layout\`, \`data-width\`, \`data-number-column="true"\` on the table |
| Quote | \`<blockquote><p>text</p></blockquote>\` |
| Code block | \`<pre><code class="language-python">code</code></pre>\` (write \`<\` as \`&lt;\` and \`&\` as \`&amp;\` inside) |
| Rule | \`<hr>\` |
| Panel | \`<div data-type="panel-info"><p>text</p></div>\`: info, note, warning, success, error; custom: \`data-type="panel-custom" data-icon=":rocket:" data-color="#DEEBFF"\` |
| Expand | \`<details><summary>Title</summary><p>Hidden content</p></details>\` (inside a table cell it becomes a nested expand) |
| Layout | \`<section data-type="layout-two-equal"><div data-type="column"><p>Left</p></div><div data-type="column"><p>Right</p></div></section>\`: layout-two-equal, layout-two-left-sidebar, layout-two-right-sidebar, layout-three-equal, layout-three-with-sidebars; or give every column a \`data-width\` (percent, as a number) |
| Image / file | \`<figure data-type="media-single" data-layout="center" data-width="80" data-width-type="percentage"><div data-type="media" data-media-type="file" data-id="FILE_ID" data-collection="COLLECTION"></div></figure>\`; an optional \`<figcaption>\` inside the figure. External image: \`<img src="https://…" alt="…">\` on its own (not inside \`<p>\`) |
| Link card | \`<a href="URL" data-card-appearance="block"></a>\` or \`embed\` (a playable full view), on its own outside \`<p>\` |
| Macro | \`<div data-type="extension" data-extension-type="com.atlassian.confluence.macro.core" data-extension-key="toc" data-parameters='{"macroParams":{"maxLevel":{"value":"3"}}}'></div>\`; with a body: \`data-type="bodied-extension"\` |

Paragraphs and headings take \`style="text-align: center"\` (or \`end\`) or \`style="margin-left: 30px"\` (indent, multiples of 30px).
Code blocks, expands and layouts take \`data-breakout="wide"\` or \`"full-width"\`.`;

const INLINE = `## Inline elements

| Element | HTML |
|---|---|
| Bold, italic, underline, strike | \`<strong>\`, \`<em>\`, \`<u>\`, \`<s>\` |
| Inline code, sub, sup | \`<code>\`, \`<sub>\`, \`<sup>\` |
| Text colour, highlight | \`<span style="color: #bf2600">text</span>\`, \`<span style="background-color: #f8e6a0">text</span>\` (hex values) |
| Link | \`<a href="URL">text</a>\`; to a heading of the same page: \`<a href="#Heading-text">text</a>\` |
| Smart link | \`<a href="URL" data-card-appearance="inline"></a>\` (shows the target's own title; leave it empty) |
| Line break | \`<br>\` |
| Status | \`<span data-type="status" data-color="green">Done</span>\`: neutral, purple, blue, red, yellow, green |
| Date | \`<time datetime="2026-03-15">March 15, 2026</time>\` (the datetime attribute is what counts) |
| Mention | \`<span data-type="mention" data-user-id="ACCOUNT_ID">@Name</span>\` |
| Emoji | \`<span data-type="emoji" data-shortname=":rocket:" data-emoji-id="1f680" data-emoji-text="🚀">🚀</span>\` |
| Inline macro | \`<span data-type="inline-extension" data-extension-type="…" data-extension-key="…" data-parameters='{…}'></span>\` |
| Inline comment anchor | \`<span class="annotation" data-annotation-id="ID" data-annotation-type="inlineComment">text</span>\` (keep it; never invent one) |`;

const RULES = `## Rules

- Send an HTML fragment: no \`<html>\`, \`<body>\`, no markdown code fence around it.
- This is not standard HTML. Only the elements and attributes above are accepted; anything else (\`<b>\` is accepted as \`<strong>\`, \`<i>\` as \`<em>\`, but \`<div>\` without data-type, \`class\`, \`<font>\`, \`<span style="font-weight…">\`, Confluence storage XML such as \`<ac:structured-macro>\`) is refused with a message that names it, and nothing is saved.
- Text that contains \`<\` or \`&\` is written as \`&lt;\` and \`&amp;\`: "Press &lt;Enter&gt;".
- A line break in the HTML source is layout only. A line break in the text is \`<br>\`.
- Every node of content you read carries \`data-local-id\`. Keep it on nodes you send back: it is how a later edit names the node. Leave it off new nodes; one is assigned.
- Attributes \`data-adf-attrs\`, \`data-adf-absent\`, \`data-adf-marks\`, and elements with \`data-type="adf-node"\` or \`"adf-mark"\`, carry content this format has no own form for. Send them back exactly as you read them; do not write them yourself.
- Do not invent ids: \`data-user-id\` is a real account id (look it up; if unknown write the name as plain text), \`data-id\` / \`data-collection\` of media come from an upload or from the page, \`data-annotation-id\` from the page.
- A date is \`<time datetime="YYYY-MM-DD">\`, a status is a status span: do not write them as plain text when the reader should see a date or a status.
- For a macro, copy the element (type, key, parameters) from a page that has one; Confluence checks macros when the page is saved.`;

const CONFLUENCE_EDITING = `## Changing an existing page

1. Read it: getConfluenceContent with detail=full (content_format html). Keep the snapshotToken.
2. Change only what has to change, with updateConfluenceContent edits: each edit names one node by its data-local-id.
   - \`{ "name": "replaceNode", "localId": "ID", "value": "<p>new paragraph</p>" }\`: value is the whole new node (or several). To change a word, replace the paragraph that holds it.
   - \`{ "name": "insertNodeAfter" | "insertNodeBefore", "localId": "ID", "value": "<h2>New</h2><p>…</p>" }\`
   - \`{ "name": "appendNodeToEnd", "value": "<p>…</p>" }\` (with localId of a container: appended inside it)
   - \`{ "name": "deleteNode", "localId": "ID" }\`, \`{ "name": "removeNodes", "arguments": { "localIds": ["ID1", "ID2"] } }\`
   - \`{ "name": "moveNode", "localId": "ID", "arguments": { "targetLocalId": "ID2", "position": "after" } }\` (or "before")
   - \`{ "name": "setAttrs", "localId": "ID", "arguments": { "attrs": { "state": "DONE" } } }\` (ADF attribute names: state of a task, level of a heading, panelType, …)
   The value must fit where the node sits: a block where a block is, \`<li>\` items inside a list, \`<tr>\` inside a table, \`<td>\`/\`<th>\` inside a row.
3. Everything you did not name stays exactly as it was (macros, layouts, comments anchors, media). Use dryRun=true to see the resulting HTML first.
4. A whole-body replacement (body instead of edits) is for rewriting a page. Start from the HTML you read and keep every element you do not mean to remove.`;

const JIRA_NOTES = `## Jira

Jira descriptions and comments use the same HTML. Jira accepts fewer elements than Confluence: no layouts and no Confluence macros;
paragraphs, headings, lists, tables, code blocks, panels, quotes, rules, expands, mentions, emoji, dates, statuses, links and media work.
An edit replaces the whole text of the field or comment: read it as HTML, change it, and send all of it back.`;

const INTRO = `# Content format (HTML)

Bodies are written in the HTML described here. It maps one to one to the document format Confluence and Jira store (ADF), so nothing is lost
between a read and a write. Markdown is accepted for plain text only (headings, lists, tables, links, code, bold/italic); use HTML whenever
the content has or needs anything more (panels, layouts, statuses, dates, mentions, media, macros).`;

const KEYS: Record<string, string[]> = {
  createConfluencePage: [INTRO, BLOCKS, INLINE, RULES],
  updateConfluencePage: [INTRO, CONFLUENCE_EDITING, BLOCKS, INLINE, RULES],
  createJiraIssue: [INTRO, JIRA_NOTES, BLOCKS, INLINE, RULES],
  editJiraIssue: [INTRO, JIRA_NOTES, BLOCKS, INLINE, RULES],
  addOrEditJiraIssueComment: [INTRO, JIRA_NOTES, BLOCKS, INLINE, RULES],
};
const ALIASES: Record<string, string> = { createConfluenceContent: "createConfluencePage", updateConfluenceContent: "updateConfluencePage",
  createConfluenceComment: "createConfluencePage", updateConfluenceComment: "createConfluencePage" };

export const GUIDE_KEYS = Object.keys(KEYS);

export function formatGuide(toolName: unknown): { toolName: string; body: string } | undefined {
  const key = ALIASES[String(toolName)] ?? String(toolName);
  return KEYS[key] ? { toolName: key, body: KEYS[key].join("\n\n") } : undefined;
}
