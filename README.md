# Atlassian Cloud Tools for Copilot

A VS Code extension that gives GitHub Copilot (agent mode) tools for **Jira Cloud** and **Confluence Cloud**.
The tools are a re-implementation of the tools of Atlassian's own MCP server (Rovo MCP v2) on the public REST API,
with your own API token: the same tool names, the same inputs, and the same HTML format for content.

ภาษาไทย: [README.th.md](README.th.md)

## Install
1. `Extensions` → `...` → **Install from VSIX…** → pick `atlassian-cloud-tools-<version>.vsix`
2. Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens
   (a classic token, not one "with scopes")
3. `Ctrl+Shift+P` → **Atlassian Tools: Set API Token** → enter the site (`https://<company>.atlassian.net`), your email and the token.
   The token is kept in VS Code SecretStorage, not in settings.json.
4. (Optional) Set `atlassianTools.legacyDcUrls` to the old Data Center base URLs, e.g. `["https://jira.company.local", "https://wiki.company.local"]`

In Copilot Chat (Agent mode) you can reference a tool with `#`, e.g. `#getJiraIssue ABC-123`, `#searchConfluence`.
Tools that **write** always ask for confirmation first.

Requires VS Code 1.100 or later.

## How content is handled
Confluence and Jira store rich text as a document tree (ADF). The tools read that tree and write that tree. HTML and markdown exist only at the edge:

- **Read:** the tree is shown as HTML in which every node carries a `data-local-id`. Dates, statuses, mentions, emoji, task and decision state, panels, layouts, macros and media are all in it.
- **Edit:** an edit names a node by its id (`replaceNode`, `insertNodeAfter`, `deleteNode`, …). Only that node is changed in the tree; every other node goes back to Confluence exactly as it was read, without passing through HTML.
- **Nothing is dropped silently.** A node type, mark or attribute the converter has no HTML form for is carried as raw JSON and comes back unchanged. On every read each top-level node is converted back and compared with the original; a node that does not come back equal is sent as raw JSON in one piece and listed in `unconvertedNodes`.
- **Writing is strict.** HTML the parser does not know (an element, an attribute, a value) is refused with a message that names it, and nothing is saved. Confluence and Jira reject a node type they do not know when content is saved, but they drop an attribute or a mark they do not know without saying so; that is why the tools write only the attributes and marks of their own table, and `setAttrs` refuses a name the node does not have.
- **Markdown is for plain text.** A markdown read lists what it could not carry (`lostFeatures`). Replacing a page body with markdown is refused when the page holds content markdown cannot carry.

There are no rules about what a page contains (no sections, no patterns for macros or comments). The rules that exist are about the operation: the snapshot token, drafts, and what may be written.

## Tools
17 tools are registered. ✎ = writes data (shows a confirmation dialog).

| Tool | What it does | Endpoint |
|---|---|---|
| getConfluenceContent | Read a page, live doc or blog post by id or URL. `detail`: `summary` (default: title, excerpt, counts), `outline` (headings with their ids), `full` (the body). `content_format`: `html` (default) or `markdown`. `draft` reads the draft. Also reads a comment by id; folders, whiteboards, databases and embeds by title and place | `GET /wiki/api/v2/pages/{id}?body-format=atlas_doc_format` (not found → `/blogposts/{id}`) |
| createConfluenceContent ✎ | Create a page, live doc or blog post (body as HTML or markdown), an empty folder / whiteboard / database, or an embed. A page or blog post is a **draft** unless `draft=false` | `POST /wiki/api/v2/pages`, `/blogposts`, `/folders`, `/whiteboards`, `/databases`, `/embeds` |
| updateConfluenceContent ✎ | Edit nodes by id (`edits`), replace the whole body (`body`), rename (`title`). Needs the `snapshotToken` of the read. `dryRun` checks with Confluence and returns the resulting HTML. `draft` saves to the draft | `PUT /wiki/api/v2/pages/{id}` (`atlas_doc_format`); dry run: `contentbody/convert/async/storage` |
| searchConfluence | Search with CQL | `GET /wiki/rest/api/search` |
| getJiraIssue | Read an issue (description as HTML by default), extra fields by name | `GET /rest/api/3/issue/{key}` |
| searchJiraIssuesUsingJql | Search with JQL | `POST /rest/api/3/search/jql` |
| createJiraIssue ✎ | Create an issue (description as HTML or markdown; other fields by name) | `POST /rest/api/3/issue` |
| editJiraIssue ✎ | Set fields of an issue | `PUT /rest/api/3/issue/{key}` |
| transitionJiraIssue ✎ | Move an issue through its workflow | `POST /rest/api/3/issue/{key}/transitions` |
| addOrEditJiraIssueComment ✎ | Add a comment, or replace one | `POST` / `PUT /rest/api/3/issue/{key}/comment` |
| listJiraIssueComments | List the comments of an issue | `GET /rest/api/3/issue/{key}/comment` |
| atlassianUserInfo | The current user's accountId | `GET /rest/api/3/myself` |
| getAccessibleAtlassianResources | The configured site | `GET /_edge/tenant_info` |
| discover | Find an operation of the catalog by what you want to do | (no call) |
| executeRead | Run a read operation of the catalog | see below |
| executeWrite ✎ | Run a write operation of the catalog | see below |
| executeDestructive ✎ | Run an operation that removes or undoes something | see below |

### Operations (through `discover` → `execute…`)
| Operation | What it does |
|---|---|
| getContentFormatGuide | The guide to the HTML format and to editing by node id; an agent reads it once before writing |
| listConfluenceComments, getConfluenceComment | Footer and inline comments with their replies (HTML by default) |
| createConfluenceComment ✎, updateConfluenceComment ✎, updateConfluenceCommentResolution ✎ | Comment, reply, inline comment on a piece of text; replace a comment; resolve / reopen |
| getConfluenceContentAncestors, getConfluenceContentDescendants, listConfluenceContent | The path to a page, what is under a page or folder, the content of a space (also your drafts) |
| listConfluenceSpaces, getConfluenceSpace | Spaces |
| listConfluenceContentVersions, getConfluenceContentVersion, restoreConfluenceContentVersion ✎ | Version history, an old version, roll back (as a new version) |
| moveConfluenceContent ✎, copyConfluenceContent ✎ | Move a page; copy a page on the server (attachments and labels come along) |
| addLabelsToConfluenceContent ✎, removeLabelFromConfluenceContent ✎ | Labels |
| listConfluenceAttachments, createConfluenceAttachment ✎ | List attachments; upload a local file (the result has the `fileId` and `collection` a media node needs) |
| listConfluenceTasks, completeConfluenceTask ✎, reopenConfluenceTask ✎ | Inline tasks |
| listJiraIssueTransitions, lookupJiraAccountId, listJiraIssueAssignableUsers, listJiraProjects, listJiraProjectIssueTypesMetadata, getJiraIssueTypeMetaWithFields, getJiraCurrentUser | Jira look-ups |
| listJiraFields, resolveLegacyLink | Not in Atlassian's set: custom field ids by name; turning an old Data Center link into the Cloud object |

## Editing a page
1. `getConfluenceContent` with `detail=full` returns the HTML and a `snapshotToken` (`v:<version>`).
2. `updateConfluenceContent` with that token and `edits`, for example
   `[{ "name": "replaceNode", "localId": "a1b2c3d4e5f6", "value": "<p>new text</p>" }]`.
   Edit names: `replaceNode`, `insertNodeBefore`, `insertNodeAfter`, `appendNodeToEnd`, `deleteNode`, `removeNodes`, `moveNode`, `setAttrs`.
3. If the page changed since the read, the answer is `snapshot_stale` and nothing is saved; the agent reads again and rebuilds the change.
   If an id names no node, the answer is `granular_edit_unresolved` and nothing is saved.
4. The answer carries the next token. Ids stay the same from version to version: Confluence keeps the ids it is given, and a node that has none yet gets one derived from its own content.

## Drafts
- `createConfluenceContent` makes a page or blog post as an **unpublished draft** and returns its `editUrl`; you review and publish it in Confluence. `draft=false` publishes at once. A live doc has no draft step.
- Content that was never published stays a draft when it is updated; `draft=false` on the update publishes it.
- `getConfluenceContent draft=true` reads the draft of a published page (what was typed in the editor and not published yet). An update with that token and `draft=true` saves the draft. Publishing the draft of content that is already published is not done by the tools: you publish it in Confluence.
- A published token can start a draft only where Confluence has none yet, so a draft save cannot erase text someone typed.

## What is left to you
- **Publishing a draft**, unless you ask the agent to (`draft=false`).
- **Deleting and archiving.** There is no tool for either; do it in Confluence.
- Every other ✎ tool takes effect as soon as you accept its confirmation dialog.

## Limits
These come from Confluence, REST, or from following Atlassian's design; they are not worked around.

- `detail=summary` is the default of `getConfluenceContent` and returns only the first part of the text. To answer a question about a page the agent has to ask for `detail=full`.
- A draft has no version number, so a draft save is "check, then write": two saves in the same moment are not told apart.
- A pending draft is not kept in step with the published page. In one test an edit of the published page reached the draft about five seconds later; in earlier tests it never did. So the tools do not publish the draft of content that is already published: that could quietly take a published edit back.
- An edit of the published page may not reach a Confluence editor that someone has open on that page; if that person then publishes, their version wins. (Reported for Atlassian's own server as well; not tested here with two people.)
- Confluence rewrites some things on every save (the order of the marks on a text, an internal parameter of macros, link metadata). They are not content, but two versions are not byte-identical.
- Confluence does not keep the id of a few node types (an image figure, a nested table of an old page). Such a node gets its id from its content on every read, so its id changes when the node itself is changed.
- There is no tool to read part of a page: a read is a summary, the outline, or the whole body. A very large page is a large result; Copilot saves it to a file and reads it in parts (the HTML has one block per line).
- Whiteboards and databases are created empty and are not read. Rovo search, Teamwork Graph and Loom tools of Atlassian's server have no public REST API and are not here.
- Jira accepts fewer elements than Confluence (no layouts, no Confluence macros); what it refuses comes back as its error.
- A Jira description or comment is replaced as a whole: to change part of one, the agent reads it as HTML, changes it and sends all of it back.

## Development
```bash
npm install
npm run build        # bundle + regenerate contributes.languageModelTools in package.json from src/core/tools.ts
npm test             # converter and tool tests (offline)
npm run typecheck
npm run package      # → atlassian-cloud-tools-<version>.vsix

# live test against a real site: creates test content under E2E_PARENT and leaves it there
ATL_SITE=https://<site>.atlassian.net ATL_CRED_FILE=<file with one line email:token> E2E_PARENT=<page id> npm run e2e
```

Layout: `src/core/adf/` (the document tree ↔ HTML, ids, edits, markdown), `src/core/confluence.ts`, `src/core/jira.ts`, `src/core/catalog.ts` (discover / execute), `src/core/guide.ts` (the format guide), `src/extension.ts` (VS Code registration).

The test that matters most is in `test/adf.test.ts`: a document converted to HTML and back is the same document, for pages saved from a real site and for content with node types, marks and attributes the code does not know.

## License
MIT
