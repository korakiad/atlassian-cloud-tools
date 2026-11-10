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
| confluence_get_comments | Read footer + inline comments with their replies (markdown) | `GET /wiki/api/v2/pages/{id}/footer-comments`, `/inline-comments`, `/{kind}-comments/{id}/children` |
| confluence_list_attachments | List attachments (type, size, version, download link) | `GET /wiki/api/v2/pages/{id}/attachments` |
| confluence_list_spaces | List spaces | `GET /wiki/api/v2/spaces` |
| confluence_edit_page ✎ | **Partial edit** (replace_text / replace·insert·append·delete section / append / prepend) + `dryRun` + `expectedVersion` | GET storage → splice → validate → `PUT /wiki/api/v2/pages/{id}` |
| confluence_copy_page ✎ | Server-side **clone** (content never passes through the model): whole page / selected sections (`keepSections`) / clone then edit (`operations`) / whole tree (`includeChildren`) — attachments and labels come along; supports `dryRun` | `POST /wiki/rest/api/content/{id}/copy` (body override), `…/pagehierarchy/copy` + `longtask` |
| confluence_create_page ✎ | Create a page (markdown or storage); `draft` = not published yet, `liveDoc` = live doc | `POST /wiki/api/v2/pages` (`status: draft` / `subtype: live`) |
| confluence_create_content ✎ | Create an empty folder / whiteboard / database | `POST /wiki/api/v2/folders`, `/whiteboards`, `/databases` |
| confluence_update_page ✎ | Replace the whole page (only for a full rewrite); `publish` = publish a draft | `PUT /wiki/api/v2/pages/{id}` |
| confluence_add_comment ✎ | Footer comment / reply (`parentCommentId`) / inline comment on a piece of text (`inlineText`) | `POST /wiki/api/v2/footer-comments`, `/inline-comments` |
| confluence_set_labels ✎ | Add / remove labels | `POST` / `DELETE /wiki/rest/api/content/{id}/label` |
| confluence_move_page ✎ | Move a page (with its children) under another page / folder, or before / after another page | `PUT /wiki/rest/api/content/{id}/move/{position}/{targetId}` |
| confluence_restore_version ✎ | Roll back to an older version (saved as a new version, history is kept) | `POST /wiki/rest/api/content/{id}/version` |
| confluence_upload_attachment ✎ | Upload a local file as an attachment (same name = new version) | `PUT /wiki/rest/api/content/{id}/child/attachment` |
| confluence_archive_page ✎ | Archive pages (cannot be undone through the API, only in the UI) | `POST /wiki/rest/api/content/archive` + `longtask` |
| confluence_delete_content ✎ | Move to trash: page, blog post, folder, whiteboard, database, embed (never purges); `draft` = delete a draft for good | `DELETE /wiki/api/v2/{type}/{id}` |
| atlassian_resolve_link | Turn a DC / Cloud link into the object on Cloud | Jira key / CQL by title |

✎ = writes data (shows a confirmation dialog)

## Large Confluence pages (for the agent)
- Read: `outline=true` first → then only `section="s3"` (no need to load the whole page into context)
- Very large pages (tested up to ~1 MB / 1,300 headings / 3,000 macros): the outline picks a heading depth automatically; drill down with `outlineUnder`, filter with `headingContains`, page with `outlineOffset`
- Results are returned in full, never cut. A large body is sent as a text part of its own, so Copilot saves it to a file and reads it in parts (`chat.agent.largeToolResultsToDisk`, results over 8 KB). `atlassianTools.maxChars` (default `0` = no limit) brings back a hard cap for clients that cannot do this
- Text copied from a cut result (it carries a truncation marker) is refused on write, so a partly read page cannot overwrite the full one
- Edit: `confluence_edit_page` sends only the part that changes; everything else (macros, layouts, embeds) stays byte-for-byte identical
- New content can be markdown (code block → code macro) or `contentFormat: "storage"` for XHTML / macros
- A section ends at the next heading of the same or a higher level, or at a layout / panel that contains such a heading (a section never swallows a layout)
- `dryRun: true` has Confluence validate the XHTML without saving; `expectedVersion` prevents overwriting someone else's work

## Cloning Confluence pages
- Any page size (tested ~1 MB / 3,000 macros: ~9 seconds), because Confluence copies it server-side and the content never goes through the chat
- Images / attachments keep working on the new page (`copyAttachments` is true by default)
- `keepSections` + `operations` build "a new page from parts of an existing one", e.g. the next release note with the version number changed in the same step
- Duplicate title: Confluence appends " (2)" (the tool reports the real title)
- A tree copy runs as a background task; if it is still running, call again with `taskId`

## Versions, drafts, comments, deleting (behaviour verified on Cloud)
- List versions with `confluence_get_page_info` → read one with `confluence_get_page version=N` → roll back with `confluence_restore_version`
- A draft always stays at version 1; `confluence_edit_page` / `confluence_update_page` on a draft keep it a draft until you pass `publish: true`
- An inline comment needs the text exactly as shown on the page (`inlineText`); if the text appears several times, use `inlineOccurrence`. Text inside code blocks cannot be commented
- Labels cannot contain spaces (Confluence would split them into several labels, so the tool rejects them first)
- Deleting or archiving a page that has children: the children are **not** deleted / archived with it; they move up to its parent
- `confluence_delete_content` only moves content to the trash (restorable in the UI), except a draft, which is removed for good and therefore needs `draft: true`
- The content of whiteboards and databases cannot be read or edited through the API (create, move and delete only)

## Good to know after a DC → Cloud migration (the tools already handle these)
- **Jira issue keys still work**, but usernames do not: use an accountId (`jira_find_users`, `currentUser()`)
- **Custom field ids changed** → use the field name instead (`extraFields`, `fields`); it is resolved to the id for you
- **Confluence page ids changed** → `/display/SPACE/Title` links are resolved by space + title; `viewpage.action?pageId=` links need the page title
- Jira Cloud rejects unbounded JQL: add a project or a date condition

## Development
```
npm install
npm test             # unit tests for storage editing (offline)
# real e2e (creates a large test page and edits it): ATL_SITE, ATL_CRED_FILE, E2E_PARENT, E2E_ACCOUNT, E2E_SECTIONS
npm run e2e
E2E_BIG_PAGE=<id of a large page> npm run e2e:copy   # clone test (creates pages on the real site)
npm run build        # bundle + regenerate contributes.languageModelTools from src/core/tools.ts
npm run package      # produces the .vsix
npm run release      # tag v<version>, push, and publish a GitHub release with the .vsix attached (needs gh)
# smoke test against a real site (read-only unless SMOKE_WRITE=1)
ATL_SITE=https://x.atlassian.net ATL_CRED_FILE=cred.txt SMOKE_CASES='[["jira_list_projects",{}]]' node dist/smoke.js
```
To add a tool: add an object to `TOOLS` (`src/core/tools.ts`), then run `npm run build` (the manifest is regenerated for you).

## License
MIT. This project is not affiliated with or endorsed by Atlassian or GitHub.
