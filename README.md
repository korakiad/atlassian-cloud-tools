# Atlassian Cloud Tools for Copilot

A VS Code extension that gives GitHub Copilot (agent mode) tools for **Jira Cloud** and **Confluence Cloud**.
It also handles content that was migrated from Data Center (DC).

ภาษาไทย: [README.th.md](README.th.md)

## Install
1. `Extensions` → `...` → **Install from VSIX…** → pick `atlassian-cloud-tools-<version>.vsix`
2. Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens
   (a classic token, not one "with scopes")
3. `Ctrl+Shift+P` → **Atlassian Tools: Set API Token** → enter the site (`https://<company>.atlassian.net`), your email and the token.
   The token is kept in VS Code SecretStorage, not in settings.json.
4. (Optional) Set `atlassianTools.legacyDcUrls` to the old DC base URLs, e.g. `["https://jira.company.local", "https://wiki.company.local"]`

In Copilot Chat (Agent mode) you can reference a tool with `#`, e.g. `#jiraIssue ABC-123`, `#confluenceSearch`.
Tools that **write** always ask for confirmation first.

Requires VS Code 1.100 or later.

## Tools
| Tool | What it does | Endpoint |
|---|---|---|
| jira_search_issues | Search with JQL | `POST /rest/api/3/search/jql` |
| jira_get_issue | Read an issue (description as markdown) + latest comments | `GET /rest/api/3/issue/{key}?expand=renderedFields`, `/comment` |
| jira_find_users | Find an accountId by name / email | `GET /rest/api/3/user/search` |
| jira_get_transitions | List the available transitions | `GET /rest/api/3/issue/{key}/transitions` |
| jira_list_fields | Find a custom field id by name | `GET /rest/api/3/field` |
| jira_list_projects | List projects | `GET /rest/api/3/project/search` |
| jira_add_comment ✎ | Add a comment (wiki markup) | `POST /rest/api/2/issue/{key}/comment` |
| jira_transition_issue ✎ | Change the status | `POST /rest/api/3/issue/{key}/transitions` |
| jira_create_issue ✎ | Create an issue (fields can be given by name) | `POST /rest/api/2/issue` |
| confluence_search | Search with CQL or plain text | `GET /wiki/rest/api/search` |
| confluence_get_page | Read a page / blog post by id or URL (page, blog, tiny link `/wiki/x/…`): `outline` (headings + sizes), `section` (one part only), `format` markdown/storage, `version` (an older version), `draft` | `GET /wiki/api/v2/pages/{id}?body-format=storage` (not found → `/blogposts/{id}`) + render via `contentbody/convert/async/view?contentIdContext={id}` |
| confluence_list_children | Direct children of any type (page, folder, whiteboard, database, embed), paged with `cursor`; `depth` 2-10 = the whole subtree | `GET /wiki/api/v2/pages/{id}/direct-children` or `/descendants` (not found → `/folders/{id}/…`) |
| confluence_get_page_info | Page metadata without the body: ancestors (with titles), labels, version history | `GET /wiki/api/v2/pages/{id}?include-labels=true`, `/ancestors`, `/versions`, `POST /users-bulk` |
| confluence_get_comments | Read footer + inline comments with their replies, replies to replies included (markdown) | `GET /wiki/api/v2/pages/{id}/footer-comments`, `/inline-comments`, `/{kind}-comments/{id}/children` |
| confluence_list_attachments | List attachments (type, size, version, download link) | `GET /wiki/api/v2/pages/{id}/attachments` |
| confluence_list_spaces | List spaces | `GET /wiki/api/v2/spaces` |
| confluence_edit_page ✎ | **Partial edit** (replace_text / replace·insert·append·delete section / append / prepend) + `dryRun`; `expectedVersion` is required (a draft also needs `expectedLastModified`); the result lists what the edit removed | GET storage → splice → validate → `PUT /wiki/api/v2/pages/{id}` |
| confluence_copy_page ✎ | Server-side **clone** (content never passes through the model): whole page / selected sections (`keepSections`) / clone then edit (`operations`) / whole tree (`includeChildren`) — attachments and labels come along; supports `dryRun` | `POST /wiki/rest/api/content/{id}/copy` (body override), `…/pagehierarchy/copy` + `longtask` |
| confluence_create_page ✎ | Create a page as an **unpublished draft** (markdown or storage); you publish it in Confluence | `POST /wiki/api/v2/pages` (`status: draft`) |
| confluence_create_content ✎ | Create an empty folder / whiteboard / database | `POST /wiki/api/v2/folders`, `/whiteboards`, `/databases` |
| confluence_update_page ✎ | **Rename** a page (`title` without `body`: the body is kept), or replace the whole page (only for a full rewrite; an empty body is refused); `expectedVersion` is required; a draft stays a draft | `PUT /wiki/api/v2/pages/{id}` |
| confluence_add_comment ✎ | Footer comment / reply (`parentCommentId`) / inline comment on a piece of text (`inlineText`) | `POST /wiki/api/v2/footer-comments`, `/inline-comments` |
| confluence_set_labels ✎ | Add / remove labels | `POST` / `DELETE /wiki/rest/api/content/{id}/label` |
| confluence_move_page ✎ | Move a page (with its children) under another page / folder, or before / after another page | `PUT /wiki/rest/api/content/{id}/move/{position}/{targetId}` |
| confluence_restore_version ✎ | Roll back to an older version (saved as a new version, history is kept) | `POST /wiki/rest/api/content/{id}/version` |
| confluence_upload_attachment ✎ | Upload a local file as an attachment (same name = new version) | `PUT /wiki/rest/api/content/{id}/child/attachment` |
| atlassian_resolve_link | Turn a DC / Cloud link into the object on Cloud | Jira key / CQL by title |

✎ = writes data (shows a confirmation dialog)

## What is left to you
- **Publishing.** `confluence_create_page` only creates an unpublished draft and returns its link. Open it in Confluence, review it and press Publish. No tool can publish a draft, and live docs cannot be created (they have no draft step). The exception to drafts is `confluence_copy_page`: a copy is a published page as soon as it is made, including one changed with `keepSections` / `operations`.
- **Deleting and archiving.** There is no tool for either; do it in Confluence.
- Every other ✎ tool (editing or replacing a published page, comments, labels, move, copy, restore, upload, and the Jira tools) takes effect as soon as you accept its confirmation dialog.

## Safeguards
- `expectedVersion` is required by `confluence_edit_page` and `confluence_update_page`. If the page changed after it was read, the write is refused and the agent has to read it again; section ids (`s3`) belong to one version. Within one call a section id always means the section of the page as it was read, also after earlier operations in that call, and the result says when an edit changed the ids.
- An answer that is not from the Atlassian API (a redirect, a sign-in or proxy page, anything that is not JSON) is reported as an error. It is never read as an empty page, and a redirect is not followed.
- A page that comes back without the body that was asked for is an error, so it cannot be saved over as if it were empty.
- After a save, the answer must be the same page at the version that was sent; otherwise the result is reported as unknown instead of `ok`.
- **Drafts.** An unpublished draft stays at version 1 and keeps no history, so a write to a draft must also carry `expectedLastModified` (the `lastModified` of the read). If the draft was saved in between, by you in the editor or by another call, the write is refused.
- **The draft of a published page** (`draft=true`) is for reading only: that read has no version, so an edit cannot be based on it and land on other sections of the published page.
- **Trash and archive.** A page in the trash or the archive is not written: a save would put a trashed page back in the tree without the edit. A read of such a page says what it is.
- **Links to another site** (another Cloud site, the old Data Center site) are refused: the page id in them is another page on this site.
- **Rename** changes the title only. An empty body is refused instead of saving an empty page.
- **Replace all** (`replace_text` with `all`) changes the text of the page and leaves attachment file names and link addresses alone, unless `includeAttributes` is set. The result lists what was skipped.
- **What an edit removed** is in the result (`removed`): macros, images, @mentions, tasks, tables, page links and headings that are gone after the change.

## Know this before you rely on a result
These are limits of Confluence or of the chat client. The tools cannot remove them, so they are yours to keep in mind (checked on Confluence Cloud, 2026-11-30).

Reading
- **Markdown keeps** tables (a merged cell is repeated in every row / column it covers), struck-out text (`~~old~~`), task state (`- [x]`), code blocks, links and mentions. **It does not keep** text colour or highlighting: "red means do not use" is lost.
- **Content that Confluence fills in in the browser is not in a read.** A Jira issue macro gives the issue key only (not its summary or status); a child-pages list gives nothing. Whiteboards, databases and the content of attached files (PDF, Excel, Word) are not read either; an image is read as its file name.
- **Unpublished changes.** A read is the published version. When someone has changes in the editor that are not published, the result says so (`unpublishedChanges`); `draft=true` reads them. This is detected through a field Confluence does not document: if Confluence stops sending it, the note is simply absent.
- **Long pages.** A result over 8 KB is saved to a file by Copilot and read in parts. The tools return the whole page, but cannot see how much of that file the model went on to read. For a long page, ask for one section at a time.
- **Permissions.** The tools see what your account sees. A page you cannot open is reported as not found. Search can lag a few seconds behind a change.

Writing
- **A draft that is open in the editor.** Text you type reaches Confluence's API with a delay, and the check on a draft is "read, compare, save", not one step. Before you ask for a change to a draft, stop typing for a few seconds or close the editor tab. A draft has no history: what is overwritten cannot be restored.
- **A published page that someone is editing.** An edit made by a tool goes to the published page; the editor's unpublished draft does not receive it. When that person publishes, the tool's edit can be overwritten. The result warns (`unpublishedChanges`); have the pending changes published first.
- **Rewriting from markdown loses rich elements.** Markdown cannot express macros, images, @mentions or page links, so a section the agent rewrites from a markdown read loses them. The result lists them (`removed`), but the confirmation dialog shows only the start of the new text, not what will go. A published page can be rolled back (`confluence_restore_version`); a draft cannot.
- **`@name` in new text is plain text.** Nobody is notified. A real mention needs storage format with the person's account id.
- **Uploading a file with a name that exists** makes a new version of that attachment, so every place that shows it shows the new file (the result says `replaced`).
- **A copy is published at once** (see above), with the content it has at that moment.

## Large Confluence pages (for the agent)
- Read: `outline=true` first → then only `section="s3"` (no need to load the whole page into context)
- Very large pages (tested up to ~1 MB / 1,300 headings / 3,000 macros): the outline picks a heading depth automatically; drill down with `outlineUnder`, filter with `headingContains`, page with `outlineOffset`
- Results are returned in full, never cut. A large body is sent as a text part of its own, so Copilot saves it to a file and reads it in parts (`chat.agent.largeToolResultsToDisk`, results over 8 KB). `atlassianTools.maxChars` (default `0` = no limit) brings back a hard cap for clients that cannot do this
- Text copied from a cut result (it carries a truncation marker) is refused on write, so a partly read page cannot overwrite the full one
- Edit: `confluence_edit_page` sends only the part that changes; everything else (macros, layouts, embeds) stays byte-for-byte identical
- New content can be markdown (code block → code macro; a list of `- [ ]` items → a real task list) or `contentFormat: "storage"` for XHTML / macros
- A section ends at the next heading of the same or a higher level, or at a layout / panel that contains such a heading (a section never swallows a layout)
- `dryRun: true` has Confluence validate the XHTML without saving; `expectedVersion` (required) prevents overwriting someone else's work

## Cloning Confluence pages
- Any page size (tested ~1 MB / 3,000 macros: ~9 seconds), because Confluence copies it server-side and the content never goes through the chat
- Images / attachments keep working on the new page (`copyAttachments` is true by default)
- `keepSections` + `operations` build "a new page from parts of an existing one", e.g. the next release note with the version number changed in the same step. Section ids in `operations` are those of the source page; one that is not among the kept sections is refused
- Duplicate title: Confluence appends " (2)" (the tool reports the real title)
- A tree copy runs as a background task; if it is still running, call again with `taskId`

## Versions, drafts, comments (behaviour verified on Cloud)
- List versions with `confluence_get_page_info` → read one with `confluence_get_page version=N` → roll back with `confluence_restore_version`
- A draft always stays at version 1, so `expectedVersion` cannot tell whether a draft changed; the time of its last save does, and a write to a draft has to carry it (`expectedLastModified`). `confluence_edit_page` / `confluence_update_page` on a draft keep it a draft
- An inline comment needs the text exactly as shown on the page (`inlineText`); if the text appears several times, use `inlineOccurrence`. Text inside code blocks cannot be commented
- Labels cannot contain spaces (Confluence would split them into several labels, so the tool rejects them first)
- The content of whiteboards and databases cannot be read or edited through the API (create and move only)

## Good to know after a DC → Cloud migration (the tools already handle these)
- **Jira issue keys still work**, but usernames do not: use an accountId (`jira_find_users`, `currentUser()`)
- **Custom field ids changed** → use the field name instead (`extraFields`, `fields`); it is resolved to the id for you
- **Confluence page ids changed** → `/display/SPACE/Title` links are resolved by space + title; `viewpage.action?pageId=` links need the page title
- Jira Cloud rejects unbounded JQL: add a project or a date condition

## Development
```
npm install
npm test             # unit tests (offline): storage editing; client and write tools against a stubbed fetch
# real e2e (creates a large test page and edits it): ATL_SITE, ATL_CRED_FILE, E2E_PARENT, E2E_ACCOUNT, E2E_SECTIONS
npm run e2e
E2E_BIG_PAGE=<id of a large page> npm run e2e:copy   # clone test (creates pages on the real site)
npm run e2e:draft    # probe: can a published page be edited as a draft through REST? (creates one test page; options in test/e2e-draft.ts)
npm run build        # bundle + regenerate contributes.languageModelTools from src/core/tools.ts
npm run package      # produces the .vsix
npm run release      # tag v<version>, push, and publish a GitHub release with the .vsix attached (needs gh)
# smoke test against a real site (read-only unless SMOKE_WRITE=1)
ATL_SITE=https://x.atlassian.net ATL_CRED_FILE=cred.txt SMOKE_CASES='[["jira_list_projects",{}]]' node dist/smoke.js
```
To add a tool: add an object to `TOOLS` (`src/core/tools.ts`), then run `npm run build` (the manifest is regenerated for you).

## License
MIT. This project is not affiliated with or endorsed by Atlassian or GitHub.
