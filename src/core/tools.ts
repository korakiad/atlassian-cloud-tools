// Single source of truth for every tool: manifest metadata (package.json) + implementation.
// Endpoint choices follow what Atlassian's own Rovo MCP v2 uses (see atlassian-mcp-v2-re/FINDINGS-confluence.md).
import { readFile, stat } from "fs/promises";
import { basename, extname, isAbsolute } from "path";
import { AtlassianClient, AtlassianError, type Query } from "./client";
import { htmlToMarkdown } from "./format";
import { applyEdits, EditError, findSection, numberTasks, outline, removedByChange, sectionStorage, toStorage } from "./storage";

export interface ToolDef<I = any> {
  name: string;
  displayName: string;
  toolReferenceName: string;
  modelDescription: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  /** Short human summary used for progress / confirmation. */
  describe(input: I): string;
  run(c: AtlassianClient, input: I, signal?: AbortSignal): Promise<unknown>;
}

const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const N = (description: string, extra: Record<string, unknown> = {}) => ({ type: "number", description, ...extra });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });

// ---------- helpers ----------
const ISSUE_FIELDS = ["summary", "status", "issuetype", "priority", "assignee", "reporter", "labels", "components",
  "fixVersions", "created", "updated", "duedate", "parent", "issuelinks", "description", "resolution"];

function slimIssue(i: any, site: string, rendered?: any) {
  const f = i.fields ?? {};
  return {
    key: i.key, id: i.id, url: `${site}/browse/${i.key}`,
    summary: f.summary, type: f.issuetype?.name, status: f.status?.name, statusCategory: f.status?.statusCategory?.key,
    priority: f.priority?.name, assignee: f.assignee ? { name: f.assignee.displayName, accountId: f.assignee.accountId } : null,
    reporter: f.reporter?.displayName, labels: f.labels, components: f.components?.map((x: any) => x.name),
    fixVersions: f.fixVersions?.map((x: any) => x.name), parent: f.parent?.key, resolution: f.resolution?.name,
    created: f.created, updated: f.updated, duedate: f.duedate,
    links: f.issuelinks?.map((l: any) => ({ type: l.inwardIssue ? l.type?.inward : l.type?.outward,
      key: (l.inwardIssue ?? l.outwardIssue)?.key, summary: (l.inwardIssue ?? l.outwardIssue)?.fields?.summary })),
    ...(rendered ? { description: htmlToMarkdown(rendered.description) } : {}),
  };
}

function pageUrl(site: string, p: any) {
  const webui = p?._links?.webui;
  return webui ? `${site}/wiki${webui}` : undefined;
}

/** Tiny link key (/wiki/x/{key}) → content id. The key is base64 of the id as little-endian bytes,
 *  with "/"→"-", "+"→"_" and the trailing zero bytes ("A"s) stripped. */
function tinyKeyToId(key: string): string | undefined {
  const b64 = key.replace(/-/g, "/").replace(/_/g, "+");
  if (!/^[A-Za-z0-9+/]{1,11}$/.test(b64)) return undefined;
  const buf = Buffer.from(b64.padEnd(11, "A") + "=", "base64");
  const id = buf.length === 8 ? buf.readBigUInt64LE(0).toString() : "0";
  return id === "0" ? undefined : id;
}

/** Accepts a numeric id or a Cloud URL of a page / live doc (…/pages/123/…, ?pageId=123),
 *  a blog post (…/blog/2026/11/05/123/…) or a tiny link (…/wiki/x/AbCd). A URL given as pageId works too. */
export function pageIdFrom(input: { pageId?: string; url?: string }, site?: string): string {
  const raw = String(input.pageId ?? "").trim();
  if (/^\d+$/.test(raw)) return raw;
  const u = (raw || String(input.url ?? "")).trim();
  // A link to another site carries a page id of that site: on this site the same number is a different page.
  const host = u.match(/^(?:https?:)?\/\/([^/?#]+)/i)?.[1] ?? u.match(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)(?=[/?#])/i)?.[1];
  const own = site ? new URL(site).host : undefined;
  if (host && own && host.toLowerCase() !== own.toLowerCase())
    throw new AtlassianError(400, `This link is on ${host}, not on ${own}: its page id names a different page on this site, so nothing was read or changed.`,
      "For a link from the old Data Center site call atlassian_resolve_link; otherwise find the page with confluence_search. " +
      "If it is this same site under another address, pass the numeric pageId instead of the link.");
  const m = u.match(/\/pages\/(\d+)/) ?? u.match(/[?&]pageId=(\d+)/) ??
    u.match(/\/blog\/(?:\d{4}\/\d{1,2}\/\d{1,2}\/)?(\d+)(?=[/?#]|$)/);
  if (m) return m[1];
  const tiny = u.match(/\/x\/([A-Za-z0-9_-]+)(?=[/?#]|$)/);
  const id = tiny && tinyKeyToId(tiny[1]);
  if (id) return id;
  throw new AtlassianError(400, "Provide a numeric pageId or a Confluence Cloud page / blog post URL.",
    "For an old Data Center link, call atlassian_resolve_link first.");
}

async function spaceIdFromKey(c: AtlassianClient, key: string): Promise<string> {
  const r = await c.request("GET", "/wiki/api/v2/spaces", { query: { keys: key, limit: 1 } });
  const s = r.results?.[0];
  if (!s) throw new AtlassianError(404, `Space '${key}' not found`, "Check the space key with confluence_list_spaces.");
  return s.id;
}

/** Space of a parent that may be a page or a folder. */
async function spaceIdOfParent(c: AtlassianClient, parentId: string, signal?: AbortSignal): Promise<string> {
  const id = encodeURIComponent(parentId);
  try { return (await c.request("GET", `/wiki/api/v2/pages/${id}`, { signal })).spaceId; }
  catch (e) {
    if (!(e instanceof AtlassianError && e.status === 404)) throw e;
    try { return (await c.request("GET", `/wiki/api/v2/folders/${id}`, { signal })).spaceId; }
    catch (e2) { throw e2 instanceof AtlassianError && e2.status === 404 ? e : e2; }
  }
}

const cursorOf = (r: any): string | undefined =>
  r?._links?.next ? new URL("https://x" + r._links.next).searchParams.get("cursor") ?? undefined : undefined;

const clamp = (v: unknown, lo: number, hi: number, def: number) => {
  const n = v === undefined || v === null ? def : Number(v);
  return Math.min(Math.max(Number.isFinite(n) ? n : def, lo), hi);
};

/** accountId → display name (best effort: an empty map if the lookup fails). */
async function userNames(c: AtlassianClient, ids: Array<string | undefined>, signal?: AbortSignal): Promise<Record<string, string>> {
  const uniq = [...new Set(ids.filter((x): x is string => !!x))].slice(0, 250);
  if (!uniq.length) return {};
  try {
    const r = await c.request("POST", "/wiki/api/v2/users-bulk", { signal, body: { accountIds: uniq } });
    return Object.fromEntries((r.results ?? []).map((u: any) => [u.accountId, u.displayName ?? u.publicName]));
  } catch { return {}; }
}

const MENTION = /<ac:link[^>]*>\s*<ri:user[^>]*ri:account-id="([^"]+)"[^>]*\/>\s*(?:<\/ri:user>\s*)?<\/ac:link>/g;
/** Comment bodies are small storage XHTML: convert directly (no render round-trip), keeping @mentions. */
function commentMarkdown(storage: string, names: Record<string, string>): string {
  // Storage is not HTML: a task list and a code block are rewritten to the HTML Confluence renders for them, so they are read
  // like on a page. Left as they are, a task reads "1completereview" (id, status and text run together) and code loses its text.
  const html = storage.replace(MENTION, (_, id) => `@${names[id] ?? id}`)
    .replace(/<ac:structured-macro\b[^>]*\bac:name="code"[^>]*>([\s\S]*?)<ac:plain-text-body>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ac:plain-text-body>\s*<\/ac:structured-macro>/g,
      (_, params: string, code: string) => {
        const lang = params.match(/ac:name="language"[^>]*>([^<]*)</)?.[1] ?? "";
        return `<pre data-syntaxhighlighter-params="brush: ${lang}">${code.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`;
      })
    .replace(/<ac:task-id>[^<]*<\/ac:task-id>/g, "")
    .replace(/<ac:task>\s*<ac:task-status>([^<]*)<\/ac:task-status>\s*<ac:task-body>/g, (_, status: string) =>
      `<li data-inline-task-id=""${status.trim() === "complete" ? ' class="checked"' : ""}>`)
    .replace(/<\/ac:task-body>\s*<\/ac:task>/g, "</li>")
    .replace(/<ac:task-list>/g, "<ul>").replace(/<\/ac:task-list>/g, "</ul>");
  return htmlToMarkdown(html);
}

/** Text of a page as a reader sees it (tags dropped, entities decoded), used to anchor inline comments. */
export function storageText(storage: string): string {
  // Confluence does not anchor comments in macro parameters or plain-text macro bodies (code blocks), so they are left out.
  return decodeEntities(storage
    .replace(/<ac:parameter\b[^>]*>[\s\S]*?<\/ac:parameter>/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<[^>]+>/g, ""));
}
export function countMatches(text: string, find: string): number {
  if (!find) return 0;
  let n = 0;
  for (let p = text.indexOf(find); p !== -1; p = text.indexOf(find, p + find.length)) n++;
  return n;
}

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json",
  ".xml": "application/xml", ".html": "text/html", ".zip": "application/zip", ".log": "text/plain",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** v2 page, falling back to blog post. Adds _kind. */
async function getPageOrBlog(c: AtlassianClient, id: string, bodyFormat: "storage" | "view" | undefined, signal?: AbortSignal, extra?: Query): Promise<any> {
  const q: Query | undefined = bodyFormat || extra ? { ...(bodyFormat ? { "body-format": bodyFormat } : {}), ...extra } : undefined;
  const get = async (coll: string, kind: string) =>
    asContent(await c.request("GET", `/wiki/api/v2/${coll}/${encodeURIComponent(id)}`, { signal, query: q }), kind, id, bodyFormat);
  try {
    return await get("pages", "page");
  } catch (e) {
    if (!(e instanceof AtlassianError && e.status === 404)) throw e;
    try {
      return await get("blogposts", "blogpost");
    } catch (e2) {
      if (!(e2 instanceof AtlassianError && e2.status === 404)) throw e2;
      throw new AtlassianError(404, `No page or blog post found with id ${id}`, e.guidance);
    }
  }
}

/** Refuses an answer that is not the content asked for. A body that was asked for but is missing is an error,
 *  never an empty page: an edit built on it would save the page without its content. */
function asContent(p: any, kind: string, id: string, bodyFormat: string | undefined): any {
  if (!p || typeof p !== "object" || Array.isArray(p) || p.id === undefined || p.id === null)
    throw new AtlassianError(502, `Confluence did not return a ${kind} for id ${id}`,
      "The answer has no content id, so nothing was read and nothing was changed. Retry; if it happens again, tell the user.");
  if (bodyFormat && typeof p.body?.[bodyFormat]?.value !== "string")
    throw new AtlassianError(502, `Confluence returned ${kind} ${p.id} without its ${bodyFormat} body`,
      "The body is missing from the answer, so the page was not read and nothing was changed. Do not treat the page as empty. Retry; if it happens again, tell the user.");
  return { ...p, _kind: kind };
}

/** The version the caller read. Section ids (s1, s2, …) and the text to replace belong to one version,
 *  so a write without it could land on a page that has changed since. */
function expectedVersionOf(i: { expectedVersion?: unknown }): number {
  const v = i.expectedVersion;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN; // a model may send "5"
  if (!Number.isInteger(n) || n < 1)
    throw new AtlassianError(400, "expectedVersion is required: the version number returned by your last read of this page.",
      "Read the page with confluence_get_page (outline, section or full) and pass the version it returns.");
  return n;
}

/** A refusal when the content cannot be written, or is no longer what the caller read; undefined when the write may go ahead.
 *  - Only current content and unpublished drafts are written: a save on a page in the trash restores the page and drops the edit.
 *  - A published page must still be at the version that was read.
 *  - An unpublished draft stays at version 1 whatever happens to it (and keeps no history), so the time of its last save
 *    is compared instead. It changes on every save, by REST or from the editor. */
function staleRead(cur: any, expected: number, expectedLastModified: unknown) {
  if (cur.status !== "current" && cur.status !== "draft")
    return { ok: false, reason: "not_editable", status: cur.status,
      guidance: `This ${cur._kind} is ${cur.status === "trashed" ? "in the trash" : String(cur.status)}, so nothing was changed. ` +
        "Tell the user: restoring it is done by the user in Confluence, and only then can it be edited." };
  const current = cur.version?.number;
  if (!Number.isInteger(current))
    throw new AtlassianError(502, `Confluence returned ${cur._kind} ${cur.id} without a version number`, "Nothing was changed. Retry; if it happens again, tell the user.");
  if (current !== expected) return { ok: false, reason: "version_conflict", currentVersion: current,
    guidance: "The page changed since you read it. Read it again with confluence_get_page and rebuild the change on the latest content. " +
      "Do not just resend the same input with currentVersion: section ids and text may have moved." };
  if (cur.status !== "draft") return undefined;
  const at = cur.version?.createdAt;
  const given = typeof expectedLastModified === "string" ? expectedLastModified.trim() : "";
  if (given && typeof at === "string" && Date.parse(given) === Date.parse(at)) return undefined;
  return given
    ? { ok: false, reason: "draft_changed", lastModified: at,
        guidance: "The draft was saved again after you read it (by the user in the Confluence editor, or by another call), so nothing was changed. " +
          "Read it again with confluence_get_page and rebuild the change on that content, then pass its lastModified as expectedLastModified. " +
          "Do not just resend the same input with the new lastModified: that would erase what was written in between." }
    : { ok: false, reason: "draft_needs_last_modified",
        guidance: "This is an unpublished draft. A draft always stays at version 1, so expectedVersion cannot tell whether it changed. Nothing was changed. " +
          "Read the draft with confluence_get_page and pass the lastModified it returns as expectedLastModified." };
}

/** Whether the Confluence editor holds changes of a published page that are not published yet; undefined = cannot tell.
 *  Confluence has no field for it. The page's hidden draft then carries another ncsStepVersion than the published version
 *  (checked on Cloud, 2026-11-30). Comparing the two bodies does not work: the draft body is often a re-serialised copy. */
async function hasUnpublishedChanges(c: AtlassianClient, cur: any, signal?: AbortSignal): Promise<boolean | undefined> {
  if (cur.status !== "current") return undefined;
  try {
    const coll = cur._kind === "blogpost" ? "blogposts" : "pages";
    const d = await c.request("GET", `/wiki/api/v2/${coll}/${encodeURIComponent(cur.id)}`, { signal, query: { "get-draft": true } });
    const ncs = d?.version?.ncsStepVersion;
    if (d?.status !== "draft" || ncs === undefined || ncs === null) return undefined;
    return String(ncs) !== String(cur.version?.ncsStepVersion ?? "1"); // a page nobody opened in the editor has none; its draft is at 1
  } catch { return undefined; }
}
const UNPUBLISHED_ON_READ = "Someone has changes to this page in the Confluence editor that are not published yet. This read is the published version " +
  "and does not contain them (draft=true reads them). Tell the user, in case their question is about the newer text.";
const UNPUBLISHED_ON_WRITE = "This page has unpublished changes in the Confluence editor. An edit made here goes to the published page and is not in the editor's draft: " +
  "when that draft is published, the edit can be overwritten. Tell the user.";

/** What a change took away from a page, for the result of a write. Markdown cannot carry macros, images, mentions or tasks. */
function lossReport(before: string, after: string) {
  const removed = removedByChange(before, after);
  return removed ? { removed, removedNote: "The change takes these away from the page (elements counted by kind, headings by title). Content written as markdown " +
    "cannot carry macros, images, @mentions or page links, so a part rewritten from a markdown read loses them. If the user did not ask for that, " +
    "tell them what was removed; to keep such elements, edit with replace_text or contentFormat=storage." } : {};
}

/** Saves a new body; cur has passed staleRead. An unpublished draft stays a draft: publishing is left to the user in Confluence. */
async function putBody(c: AtlassianClient, cur: any, body: string, message?: string, minorEdit?: boolean, signal?: AbortSignal, title?: string) {
  const coll = cur._kind === "blogpost" ? "blogposts" : "pages";
  const draft = cur.status === "draft";
  const number = draft ? 1 : cur.version.number + 1;
  const storage = numberTasks(body);
  const p = await c.request("PUT", `/wiki/api/v2/${coll}/${encodeURIComponent(cur.id)}`, { signal, body: {
    id: cur.id, status: draft ? "draft" : "current", title: title ?? cur.title, body: { representation: "storage", value: storage },
    version: { number, message, minorEdit: !!minorEdit } } });
  // The answer must be the content that was saved, at the version that was sent (a draft keeps its own numbering).
  if (!p || typeof p !== "object" || String(p.id) !== String(cur.id) || (!draft && p.version?.number !== number))
    throw new AtlassianError(502, "Confluence answered the save with something other than the saved content",
      "It is not known whether the change was saved. Read the page again with confluence_get_page and check its version before retrying.");
  return p;
}

/** What to tell the user after saving content that was (or was created as) an unpublished draft. */
function draftInfo(site: string, p: any) {
  const editui = p._links?.editui;
  return { ...(editui ? { editUrl: `${site}/wiki${editui}` } : {}),
    note: p.status === "draft"
      ? "This is an unpublished draft: nothing is published yet. This tool cannot publish; tell the user to open it in Confluence (editUrl, or url), review it and press Publish."
      : `A draft was saved, but Confluence reports status ${JSON.stringify(p.status)}. Tell the user.` };
}

const headingsOf = (storage: string) => outline(storage).map((h) => `${h.level}|${h.title}`).join("\n");

/** Render storage → view HTML via Confluence (nothing is saved). Doubles as a validator: invalid XHTML yields error.
 *  contextId = the page the storage belongs to; without it attachments (images) and page-relative macros do not resolve. */
async function renderStorage(c: AtlassianClient, storage: string, signal?: AbortSignal, contextId?: string): Promise<{ html: string; error?: string }> {
  if (!storage.trim()) return { html: "" };
  const { asyncId } = await c.request("POST", "/wiki/rest/api/contentbody/convert/async/view", { signal,
    query: { contentIdContext: contextId }, body: { value: storage, representation: "storage" } });
  for (let k = 0, wait = 300; k < 40; k++, wait = Math.min(wait * 1.5, 2000)) { // ~75 s budget for multi-MB pages
    await new Promise((r) => setTimeout(r, wait));
    const r = await c.request("GET", `/wiki/rest/api/contentbody/convert/async/${encodeURIComponent(asyncId)}`, { signal });
    if (r.status === "COMPLETED") {
      const m = String(r.value ?? "").match(/<div class="error fatal-render-error">([\s\S]*?)<\/div>/);
      return m ? { html: "", error: decodeEntities(m[1]).trim() } : { html: r.value ?? "" };
    }
    if (r.status === "FAILED") return { html: "", error: r.error ?? "render failed" };
  }
  throw new AtlassianError(504, "Confluence render timed out", "Retry; for very large pages read by section.");
}

const OUTLINE_LIMIT = 300;
/** Outline that stays small on huge pages: auto depth, drill-down, filter, paging; compact tuples. */
function outlineView(storage: string, i: { outlineUnder?: string; headingContains?: string; maxLevel?: number; outlineOffset?: number }) {
  const all = outline(storage);
  let items = all, scope: unknown;
  if (i.outlineUnder) {
    let sec;
    try { sec = findSection(storage, i.outlineUnder); } catch (e) { if (e instanceof EditError) return { ok: false, reason: "section_not_found", guidance: e.message }; throw e; }
    items = all.filter((x) => x.start > sec.start && x.start < sec.end);
    scope = { id: sec.id, title: sec.title };
  }
  if (i.headingContains) { const q = i.headingContains.toLowerCase(); items = items.filter((x) => x.title.toLowerCase().includes(q)); }
  let maxLevel = i.maxLevel, auto = false;
  if (!maxLevel && items.length > OUTLINE_LIMIT) {
    const levels = [...new Set(items.map((x) => x.level))].sort();
    maxLevel = levels[0];
    for (const L of levels) if (items.filter((x) => x.level <= L).length <= OUTLINE_LIMIT) maxLevel = L;
    // Too few to be useful (e.g. a single h1 over hundreds of h2s)? Go one level deeper and page instead.
    const deeper = levels.find((L) => L > maxLevel!);
    if (deeper && items.filter((x) => x.level <= maxLevel!).length < 30) maxLevel = deeper;
    auto = true;
  }
  if (maxLevel) items = items.filter((x) => x.level <= maxLevel!);
  const off = Math.max(0, i.outlineOffset ?? 0), page = items.slice(off, off + OUTLINE_LIMIT);
  const next = off + page.length < items.length ? off + page.length : undefined;
  return {
    totalHeadings: all.length, matched: items.length, ...(scope ? { scope } : {}), ...(maxLevel ? { maxLevel } : {}),
    outlineFormat: "[sectionId, level, title, chars]",
    outline: page.map((x) => [x.id, x.level, x.title, x.end - x.start]),
    ...(next !== undefined ? { nextOffset: next } : {}),
    ...(auto ? { hint: `Page has ${all.length} headings; showing levels ≤ ${maxLevel}` + (next !== undefined ? `, page with outlineOffset=${next}` : "") + `. Use outlineUnder=<sectionId> for deeper headings of one section.` } : {}),
  };
}

/** Poll a Confluence long-running task (tree copy) for up to waitSec seconds. */
async function longTaskStatus(c: AtlassianClient, taskId: string, signal: AbortSignal | undefined, waitSec: number) {
  const deadline = Date.now() + waitSec * 1000;
  let t: any;
  for (let wait = 1000; ; wait = Math.min(wait * 1.5, 5000)) {
    t = await c.request("GET", `/wiki/rest/api/longtask/${encodeURIComponent(taskId)}`, { signal });
    if (t.finished || Date.now() + wait > deadline) break;
    await new Promise((r) => setTimeout(r, wait));
  }
  const msgs: string[] = (t.messages ?? []).map((m: any) => m.translation ?? m.key ?? JSON.stringify(m)).slice(-5);
  // The final message is JSON like {"status":{"key":"STATUS_COPIED_PAGES","args":["3"]},"destinationId":"360462",...}
  let newRootPageId: string | undefined, pagesCopied: number | undefined;
  for (const m of msgs) { try { const j = JSON.parse(m); newRootPageId ??= j.destinationId; pagesCopied ??= j.totalPageNeedToCopy; } catch { /* plain text */ } }
  return t.finished
    ? { ok: !!t.successful, taskId, finished: true, successful: t.successful, elapsedMs: t.elapsedTime, newRootPageId, pagesCopied,
        ...(newRootPageId ? { url: `${c.site}/wiki/pages/viewpage.action?pageId=${newRootPageId}` } : {}), messages: msgs,
        ...(t.errors?.length ? { errors: t.errors.map((e: any) => e.message?.translation ?? JSON.stringify(e)).slice(0, 5) } : {}),
        guidance: t.successful ? "Done. List the copied pages with confluence_list_children on newRootPageId (search may lag a few seconds)." : "Copy failed; see errors." }
    : { ok: true, taskId, finished: false, percentageComplete: t.percentageComplete, messages: msgs,
        guidance: "Still running. Call confluence_copy_page again with this taskId to check progress." };
}

const decodeEntities = (s: string) => s
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

const cqlEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

// ---------- tools ----------
export const TOOLS: ToolDef[] = [
  // ===== Jira (read) =====
  {
    name: "jira_search_issues", displayName: "Jira: Search issues (JQL)", toolReferenceName: "jiraSearch", readOnly: true,
    modelDescription: "Search Jira Cloud issues with JQL and return a compact list (key, summary, status, assignee, updated). " +
      "JQL must be bounded (e.g. include project = X or updated >= -30d). Users are identified by accountId on Cloud, not usernames: " +
      "use currentUser() or look up ids with jira_find_users. Page with nextPageToken until isLast is true. Use jira_get_issue for full details.",
    inputSchema: obj({
      jql: S("JQL query, e.g. project = ABC AND statusCategory != Done ORDER BY updated DESC"),
      maxResults: N("Max issues to return (1-100, default 25)"),
      extraFields: { type: "array", items: { type: "string" }, description: "Extra field ids or names to include (e.g. 'Story Points', 'Sprint')." },
      nextPageToken: S("Token from a previous call to get the next page"),
    }, ["jql"]),
    describe: (i) => `Search Jira: ${i.jql}`,
    async run(c, i, signal) {
      const extra = i.extraFields?.length ? await c.resolveFieldIds(i.extraFields) : { ids: [] as string[], names: {} as Record<string, string>, unknown: [] as string[] };
      const r = await c.request("POST", "/rest/api/3/search/jql", { signal, body: {
        jql: i.jql, maxResults: Math.min(Math.max(i.maxResults ?? 25, 1), 100), nextPageToken: i.nextPageToken,
        fields: [...ISSUE_FIELDS.filter((f) => f !== "description"), ...extra.ids] } });
      return {
        issues: r.issues.map((x: any) => ({ ...slimIssue(x, c.site),
          ...(extra.ids.length ? { extra: Object.fromEntries(extra.ids.map((id) => [extra.names[id] ?? id, x.fields?.[id]])) } : {}) })),
        isLast: r.isLast ?? !r.nextPageToken, nextPageToken: r.nextPageToken,
        ...(extra.unknown.length ? { unknownFields: extra.unknown } : {}),
      };
    },
  },
  {
    name: "jira_get_issue", displayName: "Jira: Get issue", toolReferenceName: "jiraIssue", readOnly: true,
    modelDescription: "Get one Jira Cloud issue by key (e.g. ABC-123) with description as markdown, links, and the latest comments. " +
      "Issue keys are kept by the DC→Cloud migration, so old keys still work.",
    inputSchema: obj({
      issueKey: S("Issue key or id, e.g. ABC-123"),
      maxComments: N("Latest comments to include (0-50, default 10)"),
      extraFields: { type: "array", items: { type: "string" }, description: "Extra field ids or names, e.g. 'Story Points', 'Acceptance Criteria'." },
    }, ["issueKey"]),
    describe: (i) => `Read Jira issue ${i.issueKey}`,
    async run(c, i, signal) {
      const extra = i.extraFields?.length ? await c.resolveFieldIds(i.extraFields) : { ids: [] as string[], names: {} as Record<string, string>, unknown: [] as string[] };
      const issue = await c.request("GET", `/rest/api/3/issue/${encodeURIComponent(i.issueKey)}`, { signal,
        query: { fields: [...ISSUE_FIELDS, ...extra.ids].join(","), expand: "renderedFields" } });
      const n = Math.min(Math.max(i.maxComments ?? 10, 0), 50);
      let comments: unknown[] = [], totalComments: number | undefined;
      if (n > 0) {
        const cr = await c.request("GET", `/rest/api/3/issue/${encodeURIComponent(i.issueKey)}/comment`, { signal,
          query: { maxResults: n, orderBy: "-created", expand: "renderedBody" } });
        totalComments = cr.total;
        comments = cr.comments.map((x: any) => ({ id: x.id, author: x.author?.displayName, created: x.created,
          body: htmlToMarkdown(x.renderedBody) }));
      }
      return { ...slimIssue(issue, c.site, issue.renderedFields),
        ...(extra.ids.length ? { extra: Object.fromEntries(extra.ids.map((id) => [extra.names[id] ?? id, issue.renderedFields?.[id] ? htmlToMarkdown(issue.renderedFields[id]) : issue.fields?.[id]])) } : {}),
        ...(extra.unknown.length ? { unknownFields: extra.unknown } : {}),
        totalComments, comments };
    },
  },
  {
    name: "jira_find_users", displayName: "Jira: Find users", toolReferenceName: "jiraUsers", readOnly: true,
    modelDescription: "Find Jira Cloud users by name or email and return their accountId. On Cloud, JQL and assignments need accountId; " +
      "old Data Center usernames (e.g. assignee = jsmith) no longer work.",
    inputSchema: obj({ query: S("Name, display name or email") }, ["query"]),
    describe: (i) => `Find Jira user '${i.query}'`,
    async run(c, i, signal) {
      const r = await c.request("GET", "/rest/api/3/user/search", { signal, query: { query: i.query, maxResults: 20 } });
      return r.filter((u: any) => u.accountType === "atlassian").map((u: any) => ({ accountId: u.accountId,
        displayName: u.displayName, email: u.emailAddress, active: u.active }));
    },
  },
  {
    name: "jira_get_transitions", displayName: "Jira: Get transitions", toolReferenceName: "jiraTransitions", readOnly: true,
    modelDescription: "List the workflow transitions currently available for an issue (id, name, target status). Use before jira_transition_issue.",
    inputSchema: obj({ issueKey: S("Issue key, e.g. ABC-123") }, ["issueKey"]),
    describe: (i) => `List transitions for ${i.issueKey}`,
    async run(c, i, signal) {
      const r = await c.request("GET", `/rest/api/3/issue/${encodeURIComponent(i.issueKey)}/transitions`, { signal });
      return r.transitions.map((t: any) => ({ id: t.id, name: t.name, to: t.to?.name, toCategory: t.to?.statusCategory?.key }));
    },
  },
  {
    name: "jira_list_fields", displayName: "Jira: List fields", toolReferenceName: "jiraFields", readOnly: true,
    modelDescription: "List Jira fields (id, name, custom, type), optionally filtered by name. Custom field ids (customfield_NNNNN) " +
      "usually differ after a DC→Cloud migration, so look them up here instead of hard-coding them.",
    inputSchema: obj({ nameContains: S("Case-insensitive filter on field name") }),
    describe: (i) => `List Jira fields${i.nameContains ? ` matching '${i.nameContains}'` : ""}`,
    async run(c, i) {
      const q = (i.nameContains ?? "").toLowerCase();
      return (await c.fields()).filter((f) => !q || f.name.toLowerCase().includes(q))
        .map((f) => ({ id: f.id, name: f.name, custom: f.custom, type: f.schema?.type }));
    },
  },
  {
    name: "jira_list_projects", displayName: "Jira: List projects", toolReferenceName: "jiraProjects", readOnly: true,
    modelDescription: "List Jira projects visible to the user (key, name, type), optionally filtered by text.",
    inputSchema: obj({ query: S("Filter by project key or name") }),
    describe: (i) => `List Jira projects${i.query ? ` '${i.query}'` : ""}`,
    async run(c, i, signal) {
      const r = await c.request("GET", "/rest/api/3/project/search", { signal, query: { query: i.query, maxResults: 50 } });
      return r.values.map((p: any) => ({ key: p.key, name: p.name, type: p.projectTypeKey, id: p.id }));
    },
  },
  // ===== Jira (write) =====
  {
    name: "jira_add_comment", displayName: "Jira: Add comment", toolReferenceName: "jiraComment", readOnly: false,
    modelDescription: "Add a comment to a Jira issue. Write the body in Jira wiki markup (h3. Heading, *bold*, - bullet, {code}…{code}, [text|url]).",
    inputSchema: obj({ issueKey: S("Issue key, e.g. ABC-123"), body: S("Comment text in Jira wiki markup") }, ["issueKey", "body"]),
    describe: (i) => `Add comment to ${i.issueKey}:\n\n${String(i.body).slice(0, 500)}`,
    async run(c, i, signal) {
      const r = await c.request("POST", `/rest/api/2/issue/${encodeURIComponent(i.issueKey)}/comment`, { signal, body: { body: i.body } });
      return { ok: true, commentId: r.id, url: `${c.site}/browse/${i.issueKey}?focusedCommentId=${r.id}` };
    },
  },
  {
    name: "jira_transition_issue", displayName: "Jira: Transition issue", toolReferenceName: "jiraTransition", readOnly: false,
    modelDescription: "Move an issue through its workflow. Give transitionId (from jira_get_transitions) or toStatus (target status name).",
    inputSchema: obj({ issueKey: S("Issue key"), transitionId: S("Transition id"), toStatus: S("Target status name, e.g. In Progress") }, ["issueKey"]),
    describe: (i) => `Transition ${i.issueKey} → ${i.toStatus ?? `transition ${i.transitionId}`}`,
    async run(c, i, signal) {
      let id = i.transitionId;
      if (!id) {
        const r = await c.request("GET", `/rest/api/3/issue/${encodeURIComponent(i.issueKey)}/transitions`, { signal });
        const want = String(i.toStatus ?? "").toLowerCase();
        const t = r.transitions.find((t: any) => t.to?.name?.toLowerCase() === want) ?? r.transitions.find((t: any) => t.name.toLowerCase() === want);
        if (!t) return { ok: false, reason: "transition_not_available", available: r.transitions.map((t: any) => ({ id: t.id, name: t.name, to: t.to?.name })) };
        id = t.id;
      }
      await c.request("POST", `/rest/api/3/issue/${encodeURIComponent(i.issueKey)}/transitions`, { signal, body: { transition: { id } } });
      return { ok: true, issueKey: i.issueKey, transitionId: id };
    },
  },
  {
    name: "jira_create_issue", displayName: "Jira: Create issue", toolReferenceName: "jiraCreate", readOnly: false,
    modelDescription: "Create a Jira issue. description uses Jira wiki markup. fields may set extra fields by id or name " +
      "(e.g. {\"Story Points\": 3}); names are resolved to the Cloud field ids. Assignee must be an accountId.",
    inputSchema: obj({
      projectKey: S("Project key"), issueType: S("Issue type name, e.g. Task, Bug, Story"), summary: S("Summary"),
      description: S("Description in Jira wiki markup"), assigneeAccountId: S("accountId from jira_find_users"),
      labels: { type: "array", items: { type: "string" } }, parentKey: S("Parent issue key (for sub-tasks / child issues)"),
      fields: { type: "object", description: "Extra fields: {fieldIdOrName: value}" },
    }, ["projectKey", "issueType", "summary"]),
    describe: (i) => `Create ${i.issueType} in ${i.projectKey}: "${i.summary}"`,
    async run(c, i, signal) {
      const fields: Record<string, unknown> = { project: { key: i.projectKey }, issuetype: { name: i.issueType }, summary: i.summary };
      if (i.description) fields.description = i.description;
      if (i.assigneeAccountId) fields.assignee = { accountId: i.assigneeAccountId };
      if (i.labels) fields.labels = i.labels;
      if (i.parentKey) fields.parent = { key: i.parentKey };
      if (i.fields) {
        const { ids, unknown } = await c.resolveFieldIds(Object.keys(i.fields));
        if (unknown.length) return { ok: false, reason: "unknown_fields", unknownFields: unknown, guidance: "Use jira_list_fields to find the right names." };
        Object.keys(i.fields).forEach((k, idx) => (fields[ids[idx]] = i.fields[k]));
      }
      const r = await c.request("POST", "/rest/api/2/issue", { signal, body: { fields } });
      return { ok: true, key: r.key, url: `${c.site}/browse/${r.key}` };
    },
  },

  // ===== Confluence (read) =====
  {
    name: "confluence_search", displayName: "Confluence: Search (CQL)", toolReferenceName: "confluenceSearch", readOnly: true,
    modelDescription: "Search Confluence Cloud with CQL, or with plain text (converted to: text ~ \"…\" AND type in (page, blogpost)). " +
      "Returns id, title, space, url, excerpt. Page ids changed in the DC→Cloud migration; always use ids returned here. Page with cursor.",
    inputSchema: obj({
      cql: S("CQL, e.g. space = ENG AND title ~ \"release\" ORDER BY lastmodified DESC"),
      text: S("Plain-text search, used when cql is not given"),
      spaceKey: S("Optional space key to restrict a text search"),
      limit: N("Max results (1-50, default 10)"), cursor: S("Cursor from a previous call"),
    }),
    describe: (i) => `Search Confluence: ${i.cql ?? i.text}`,
    async run(c, i, signal) {
      let cql = i.cql;
      if (!cql) {
        if (!i.text) throw new AtlassianError(400, "Provide cql or text.", "");
        cql = `text ~ "${cqlEscape(i.text)}" AND type in (page, blogpost)` + (i.spaceKey ? ` AND space = "${cqlEscape(i.spaceKey)}"` : "");
      }
      const r = await c.request("GET", "/wiki/rest/api/search", { signal, query: {
        cql, limit: Math.min(Math.max(i.limit ?? 10, 1), 50), cursor: i.cursor, excerpt: "highlight" } });
      const next = r._links?.next ? new URL("https://x" + r._links.next).searchParams.get("cursor") : undefined;
      return {
        results: r.results.map((x: any) => ({ id: x.content?.id, type: x.content?.type ?? x.entityType, title: x.title ?? x.content?.title,
          space: x.resultGlobalContainer?.title, url: x.url ? `${c.site}/wiki${x.url}` : undefined, lastModified: x.lastModified,
          excerpt: decodeEntities((x.excerpt ?? "").replace(/@@@(end)?hl@@@/g, "")).replace(/\s+/g, " ").trim() })),
        totalSize: r.totalSize, nextCursor: next ?? undefined, cql,
      };
    },
  },
  {
    name: "confluence_get_page", displayName: "Confluence: Get page", toolReferenceName: "confluencePage", readOnly: true,
    modelDescription: "Read a Confluence Cloud page, live doc or blog post. Accepts pageId or a Cloud URL: page, blog post or tiny link /wiki/x/… (for old Data Center links call atlassian_resolve_link first). " +
      "For LARGE pages call with outline=true first: it returns the heading tree with section ids (s1, s2, …) and sizes; then read only the " +
      "section you need with section=\"s3\" or the heading text. format=markdown (default) is for reading/summarising; format=storage returns the raw " +
      "Confluence XHTML, which you need for exact replace_text edits with confluence_edit_page. Always note the returned version for edits. " +
      "version=N reads an older version (numbers from confluence_get_page_info); draft=true reads the unpublished draft of a page (for reading only). " +
      "Markdown keeps tables, struck-out text (~~old~~: no longer valid), task state (- [x] done) and code blocks; text colour and the content of " +
      "dynamic macros (Jira issue lists, child-page lists, includes) are not in it. If the result has unpublishedChanges, warning or readOnly, pass that on to the user.",
    inputSchema: obj({
      pageId: S("Numeric page or blog post id"), url: S("Confluence Cloud page / blog post URL or tiny link"),
      version: N("Read this historical version number instead of the current one"),
      draft: { type: "boolean", description: "Read the unpublished draft (pending edits) instead of the published version" },
      outline: { type: "boolean", description: "Return only the heading outline instead of the body. Items are [sectionId, level, title, chars]. " +
        "On huge pages only the top levels are shown; drill down with outlineUnder, filter with headingContains, page with outlineOffset." },
      outlineUnder: S("outline: list only the headings inside this section (id or heading text)"),
      headingContains: S("outline: only headings whose title contains this text (case-insensitive)"),
      maxLevel: N("outline: deepest heading level to include (1-6). Default: as deep as fits"),
      outlineOffset: N("outline: skip this many items (use nextOffset from the previous call)"),
      section: S("Section id from outline (e.g. s3) or exact heading text; returns only that section"),
      format: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
    }),
    describe: (i) => `Read Confluence page ${i.pageId ?? i.url}${i.version ? ` v${i.version}` : i.draft ? " (draft)" : ""}${i.outline ? " (outline)" : i.section ? ` § ${i.section}` : ""}`,
    async run(c, i, signal) {
      const id = pageIdFrom(i, c.site);
      const p = await getPageOrBlog(c, id, "storage", signal,
        i.version || i.draft ? { version: i.version || undefined, "get-draft": i.draft ? true : undefined } : undefined);
      const storage: string = p.body?.storage?.value ?? "";
      // draft=true on a published page answers "draft, version 1" too. Its section ids and text are not those of the published page,
      // so that read must not be usable as the base of an edit: no version is returned for it.
      const draftOfPublished = !!i.draft && (await getPageOrBlog(c, id, undefined, signal).catch(() => undefined))?.status !== "draft";
      const unpublished = !i.version && !i.draft ? hasUnpublishedChanges(c, p, signal) : undefined;
      const gone = !["current", "draft"].includes(p.status) && !i.version;
      const meta = { id: p.id, type: p._kind, ...(p.subtype ? { subtype: p.subtype } : {}), title: p.title, spaceId: p.spaceId, parentId: p.parentId, status: p.status,
        ...(draftOfPublished ? {} : { version: p.version?.number }), lastModified: p.version?.createdAt, url: pageUrl(c.site, p), storageChars: storage.length,
        ...(draftOfPublished ? { readOnly: "This is the editor's unpublished draft of a published page, for reading only. Its section ids and text are not those of " +
          "the published page, so it has no version and cannot be the base of confluence_edit_page / confluence_update_page. To change the page, read it without draft=true." } : {}),
        ...(gone ? { warning: `This ${p._kind} is ${p.status === "trashed" ? "in the trash (deleted)" : String(p.status)}: it is not current content and cannot be edited here. ` +
          "Say so to the user before using what it says." } : {}),
        ...(p.status === "draft" && !draftOfPublished ? { draftNote: "Unpublished draft: to edit it pass lastModified as expectedLastModified. " +
          "Text the user is typing in the open editor reaches this read with a delay." } : {}),
        ...((await unpublished) ? { unpublishedChanges: UNPUBLISHED_ON_READ } : {}) };
      if (i.outline) return { ...meta, ...outlineView(storage, i) };
      let part = storage, section: unknown;
      if (i.section) {
        try {
          const r = sectionStorage(storage, i.section);
          part = r.storage; section = { id: r.section.id, title: r.section.title, level: r.section.level };
        } catch (e) {
          if (e instanceof EditError) return { ...meta, ok: false, reason: "section_not_found", guidance: e.message };
          throw e;
        }
      }
      const hint = storage.length > 15000 && !i.section
        ? { hint: `Large page (${storage.length} storage chars). To load less, use outline=true and read sections.` } : {};
      if (i.format === "storage") return { ...meta, section, ...hint, format: "storage", body: part };
      const view = await renderStorage(c, part, signal, p.id);
      return { ...meta, section, ...hint, format: "markdown", body: htmlToMarkdown(view.html) };
    },
  },
  {
    name: "confluence_list_children", displayName: "Confluence: List children", toolReferenceName: "confluenceChildren", readOnly: true,
    modelDescription: "List the direct children of a Confluence page or folder (id, type, title). Children can be pages, folders, " +
      "whiteboards, databases or embeds; only pages can be read with confluence_get_page. Set depth (2-10) to list the whole subtree instead: " +
      "each item then has depth and parentId. If nextCursor is returned there are more: call again with cursor.",
    inputSchema: obj({ pageId: S("Parent page id or Cloud page URL (a folder id works too)"),
      depth: N("1 (default) = direct children only; 2-10 = descendants down to that depth"),
      limit: N("Max children per call (1-250, default 100)"), cursor: S("nextCursor from a previous call") }, ["pageId"]),
    describe: (i) => `List ${i.depth > 1 ? `descendants (depth ${i.depth})` : "children"} of page ${i.pageId}`,
    async run(c, i, signal) {
      const id = encodeURIComponent(pageIdFrom({ pageId: i.pageId }, c.site));
      const depth = clamp(i.depth, 1, 10, 1);
      const sub = depth > 1 ? "descendants" : "direct-children";
      const query = { limit: clamp(i.limit, 1, 250, 100), cursor: i.cursor, ...(depth > 1 ? { depth } : {}) };
      let r;
      try {
        r = await c.request("GET", `/wiki/api/v2/pages/${id}/${sub}`, { signal, query });
      } catch (e) { // not a page: the parent may be a folder
        if (!(e instanceof AtlassianError && e.status === 404)) throw e;
        try { r = await c.request("GET", `/wiki/api/v2/folders/${id}/${sub}`, { signal, query }); }
        catch (e2) { throw e2 instanceof AtlassianError && e2.status === 404 ? e : e2; }
      }
      const next = cursorOf(r);
      return { children: r.results.map((x: any) => ({ id: x.id, type: x.type, title: x.title, status: x.status,
          ...(depth > 1 ? { depth: x.depth, parentId: x.parentId } : {}) })),
        ...(next ? { nextCursor: next } : {}) };
    },
  },
  {
    name: "confluence_get_page_info", displayName: "Confluence: Page info (path, labels, versions)", toolReferenceName: "confluencePageInfo", readOnly: true,
    modelDescription: "Metadata of a Confluence page or blog post without its body: title, status, space, ancestors (the path from the space root " +
      "down to the parent), labels, and the latest versions (number, author, date, message). Read an older version's content with confluence_get_page version=N; " +
      "roll back with confluence_restore_version.",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"),
      versionLimit: N("How many versions to list, newest first (0-50, default 5)"), versionCursor: S("nextVersionCursor from a previous call") }, ["pageId"]),
    describe: (i) => `Read info of Confluence page ${i.pageId}`,
    async run(c, i, signal) {
      const id = pageIdFrom({ pageId: i.pageId }, c.site);
      const p = await getPageOrBlog(c, id, undefined, signal, { "include-labels": true });
      const coll = p._kind === "blogpost" ? "blogposts" : "pages";
      const nVer = clamp(i.versionLimit, 0, 50, 5);
      const [anc, ver, space] = await Promise.all([
        p._kind === "page" ? c.request("GET", `/wiki/api/v2/pages/${p.id}/ancestors`, { signal, query: { limit: 250 } }) : undefined,
        nVer ? c.request("GET", `/wiki/api/v2/${coll}/${p.id}/versions`, { signal, query: { limit: nVer, cursor: i.versionCursor, sort: "-modified-date" } }) : undefined,
        c.request("GET", `/wiki/api/v2/spaces/${p.spaceId}`, { signal }).catch(() => undefined),
      ]);
      // ancestors come as {id, type} only: one bulk call for page titles, one call per folder
      const ancestors: Array<{ id: string; type: string; title?: string }> = (anc?.results ?? []).map((a: any) => ({ id: a.id, type: a.type }));
      const pageIds = ancestors.filter((a) => a.type === "page").map((a) => a.id);
      const titles: Record<string, string> = {};
      const jobs: Promise<unknown>[] = ancestors.filter((a) => a.type === "folder").map((a) =>
        c.request("GET", `/wiki/api/v2/folders/${a.id}`, { signal }).then((f) => { titles[a.id] = f.title; }).catch(() => undefined));
      if (pageIds.length) jobs.push(c.request("GET", "/wiki/api/v2/pages", { signal, query: { id: pageIds.join(","), limit: 250 } })
        .then((r) => { for (const x of r.results ?? []) titles[x.id] = x.title; }).catch(() => undefined));
      const [names] = await Promise.all([userNames(c, (ver?.results ?? []).map((v: any) => v.authorId), signal), ...jobs]);
      const nextVer = cursorOf(ver);
      return { id: p.id, type: p._kind, ...(p.subtype ? { subtype: p.subtype } : {}), title: p.title, status: p.status,
        space: space ? { id: p.spaceId, key: space.key, name: space.name } : { id: p.spaceId }, parentId: p.parentId, parentType: p.parentType,
        url: pageUrl(c.site, p), version: p.version?.number, lastModified: p.version?.createdAt,
        ancestors: ancestors.map((a) => ({ ...a, title: titles[a.id] })),
        labels: (p.labels?.results ?? []).map((l: any) => (l.prefix && l.prefix !== "global" ? `${l.prefix}:${l.name}` : l.name)),
        ...(p.labels?.meta?.hasMore ? { labelsTruncated: true } : {}),
        ...(ver ? { versions: ver.results.map((v: any) => ({ number: v.number, createdAt: v.createdAt, author: names[v.authorId] ?? v.authorId,
          ...(v.message ? { message: v.message } : {}), ...(v.minorEdit ? { minorEdit: true } : {}) })) } : {}),
        ...(nextVer ? { nextVersionCursor: nextVer } : {}) };
    },
  },
  {
    name: "confluence_get_comments", displayName: "Confluence: Get comments", toolReferenceName: "confluenceComments", readOnly: true,
    modelDescription: "Read the comments of a Confluence page or blog post as markdown: footer comments (below the page) and inline comments " +
      "(anchored to highlighted text, returned in highlighted), each with its replies. Reply with confluence_add_comment parentCommentId.",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"),
      kind: S("footer, inline or all (default)", { enum: ["all", "footer", "inline"] }),
      includeReplies: { type: "boolean", description: "Fetch the replies of each comment (default true)" },
      includeResolved: { type: "boolean", description: "Include resolved inline comments (default true)" },
      limit: N("Max top-level comments per kind (1-100, default 25)"),
      cursor: S("nextCursor from a previous call; needs kind=footer or kind=inline") }, ["pageId"]),
    describe: (i) => `Read ${i.kind && i.kind !== "all" ? `${i.kind} ` : ""}comments of Confluence page ${i.pageId}`,
    async run(c, i, signal) {
      const kinds: string[] = !i.kind || i.kind === "all" ? ["footer", "inline"] : [i.kind];
      if (i.cursor && kinds.length > 1) throw new AtlassianError(400, "cursor needs kind=footer or kind=inline.", "Repeat the call with the kind whose nextCursor you are following.");
      const p = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }, c.site), undefined, signal);
      const coll = p._kind === "blogpost" ? "blogposts" : "pages";
      const limit = clamp(i.limit, 1, 100, 25);
      const lists = await Promise.all(kinds.map((k) => c.request("GET", `/wiki/api/v2/${coll}/${p.id}/${k}-comments`, { signal,
        query: { "body-format": "storage", limit, cursor: i.cursor, sort: "created-date" } })));
      const top: any[] = lists.flatMap((r, n) => r.results.map((x: any) => ({ ...x, _kind: kinds[n] })))
        .filter((x) => i.includeResolved !== false || x.resolutionStatus !== "resolved");
      // replies: one call per comment, a few at a time. A reply to a footer comment can itself have replies, so each level is followed
      // (a reply of a reply was missing from the result before); every page of a long thread is read.
      const replies: Record<string, any[]> = {};
      const MAX_REPLIES = 500, MAX_DEPTH = 10;
      let fetched = 0, repliesTruncated = false;
      if (i.includeReplies !== false) {
        let level = top;
        for (let depth = 1; level.length; depth++) {
          if (depth > MAX_DEPTH || fetched >= MAX_REPLIES) { repliesTruncated = true; break; }
          const next: any[] = [];
          for (let k = 0; k < level.length; k += 5) {
            await Promise.all(level.slice(k, k + 5).map(async (x) => {
              const list: any[] = [];
              let cursor: string | undefined;
              do {
                const r = await c.request("GET", `/wiki/api/v2/${x._kind}-comments/${x.id}/children`, { signal,
                  query: { "body-format": "storage", limit: 100, sort: "created-date", cursor } });
                list.push(...(r.results ?? []).map((y: any) => ({ ...y, _kind: x._kind })));
                cursor = cursorOf(r);
              } while (cursor && list.length < MAX_REPLIES);
              if (cursor) repliesTruncated = true;
              replies[x.id] = list;
              fetched += list.length;
              if (x._kind === "footer") next.push(...list); // replies to an inline comment are a flat list
            }));
          }
          level = next;
        }
      }
      const all = [...top, ...Object.values(replies).flat()];
      const names = await userNames(c, [...all.map((x) => x.version?.authorId),
        ...all.flatMap((x) => [...String(x.body?.storage?.value ?? "").matchAll(MENTION)].map((m) => m[1]))], signal);
      const slim = (x: any): any => ({ id: x.id, author: names[x.version?.authorId] ?? x.version?.authorId, created: x.version?.createdAt,
        body: commentMarkdown(x.body?.storage?.value ?? "", names),
        ...(x._replyLevel && replies[x.id]?.length ? { replies: replies[x.id].map((y) => slim({ ...y, _replyLevel: true })) } : {}) });
      return { page: { id: p.id, type: p._kind, title: p.title },
        comments: top.map((x) => ({ ...slim(x), kind: x._kind,
          ...(x._kind === "inline" ? { highlighted: x.properties?.inlineOriginalSelection, resolutionStatus: x.resolutionStatus } : {}),
          ...(x._links?.webui ? { url: `${c.site}/wiki${x._links.webui}` } : {}),
          ...(replies[x.id]?.length ? { replies: replies[x.id].map((y) => slim({ ...y, _replyLevel: true })) } : {}) })),
        ...(repliesTruncated ? { repliesTruncated: "Some replies were not read (a very long or very deep thread). Say so to the user instead of treating the thread as complete." } : {}),
        ...Object.fromEntries(kinds.map((k, n) => [k === "footer" ? "nextFooterCursor" : "nextInlineCursor", cursorOf(lists[n])]).filter(([, v]) => v)) };
    },
  },
  {
    name: "confluence_list_attachments", displayName: "Confluence: List attachments", toolReferenceName: "confluenceAttachments", readOnly: true,
    modelDescription: "List the files attached to a Confluence page or blog post (title, media type, size, version, download URL). " +
      "Filter by exact filename or media type. In storage XHTML an attachment is referenced as <ri:attachment ri:filename=\"name.png\"/>.",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"), filename: S("Exact file name to look for"),
      mediaType: S("Media type filter, e.g. image/png"), limit: N("Max attachments per call (1-250, default 50)"),
      cursor: S("nextCursor from a previous call") }, ["pageId"]),
    describe: (i) => `List attachments of Confluence page ${i.pageId}`,
    async run(c, i, signal) {
      const p = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }, c.site), undefined, signal);
      const coll = p._kind === "blogpost" ? "blogposts" : "pages";
      const r = await c.request("GET", `/wiki/api/v2/${coll}/${p.id}/attachments`, { signal,
        query: { limit: clamp(i.limit, 1, 250, 50), cursor: i.cursor, filename: i.filename, mediaType: i.mediaType } });
      const next = cursorOf(r);
      return { page: { id: p.id, type: p._kind, title: p.title },
        attachments: r.results.map((a: any) => ({ id: a.id, title: a.title, mediaType: a.mediaType, fileSize: a.fileSize,
          version: a.version?.number, createdAt: a.createdAt, ...(a.comment ? { comment: a.comment } : {}),
          downloadUrl: a.downloadLink ? `${c.site}/wiki${a.downloadLink}` : undefined })),
        ...(next ? { nextCursor: next } : {}) };
    },
  },
  {
    name: "confluence_list_spaces", displayName: "Confluence: List spaces", toolReferenceName: "confluenceSpaces", readOnly: true,
    modelDescription: "List Confluence spaces (id, key, name, type). Space keys are kept by the migration; space ids are new.",
    inputSchema: obj({ nameContains: S("Case-insensitive filter on name or key") }),
    describe: () => "List Confluence spaces",
    async run(c, i, signal) {
      const out: any[] = [];
      let cursor: string | undefined;
      do {
        const r = await c.request("GET", "/wiki/api/v2/spaces", { signal, query: { limit: 250, cursor, status: "current" } });
        out.push(...r.results);
        cursor = r._links?.next ? new URL("https://x" + r._links.next).searchParams.get("cursor") ?? undefined : undefined;
      } while (cursor && out.length < 2000);
      const q = (i.nameContains ?? "").toLowerCase();
      return out.filter((s) => !q || s.name.toLowerCase().includes(q) || s.key.toLowerCase().includes(q))
        .map((s) => ({ id: s.id, key: s.key, name: s.name, type: s.type }));
    },
  },
  // ===== Confluence (write) =====
  {
    name: "confluence_edit_page", displayName: "Confluence: Edit page (partial)", toolReferenceName: "confluenceEdit", readOnly: false,
    modelDescription: "PREFERRED way to change an existing Confluence page: apply targeted edits without resending the whole page. " +
      "Untouched parts (macros, layouts, embeds) are kept exactly. Operations run in order: " +
      "replace_text {find, replace, occurrence?|all?} works on raw storage XHTML (read it with confluence_get_page format=storage); " +
      "all=true replaces the matches in the page text and leaves those inside tags (attachment file names, link addresses) alone unless includeAttributes=true; " +
      "replace_section {section, content, keepHeading=true} replaces everything under a heading, sub-headings included; insert_before_section / insert_after_section / " +
      "append_to_section {section, content}; delete_section {section}; append / prepend {content}. section = id from outline (s3) or exact heading text. " +
      "content is markdown by default (code blocks become Confluence code macros, a list of - [ ] items becomes a task list) or contentFormat=storage for raw XHTML. " +
      "Markdown cannot carry macros, images, @mentions or page links: a section rewritten from a markdown read loses them, and the result lists what was removed " +
      "(removed). When a section holds such elements, change the text with replace_text instead, or check with dryRun first. " +
      "expectedVersion is required: the version returned by your last read; if the page changed since, the edit is refused and you must read it again. " +
      "For an unpublished draft also pass expectedLastModified (lastModified of your last read): a draft stays at version 1, so its save time tells whether it changed. " +
      "Section ids belong to one version: in one call they always name the sections of the page as you read it, also after earlier operations; " +
      "after a successful edit, read the outline again before another edit that uses a section id. " +
      "Use dryRun=true to validate and preview without saving. An unpublished draft stays a draft: publishing is done by the user in Confluence.",
    inputSchema: obj({
      pageId: S("Page id"),
      expectedVersion: N("Version returned by your last read of the page; the edit is refused if the page changed since"),
      expectedLastModified: S("Unpublished drafts only: lastModified returned by your last read of the draft; the edit is refused if the draft was saved since"),
      operations: { type: "array", minItems: 1, maxItems: 25, description: "Edit operations, applied in order", items: {
        type: "object", required: ["op"], properties: {
          op: S("Operation", { enum: ["replace_text", "replace_section", "insert_before_section", "insert_after_section", "append_to_section", "delete_section", "append", "prepend"] }),
          section: S("Section id (s3) or exact heading text"),
          find: S("replace_text: exact storage XHTML to find"), replace: S("replace_text: replacement storage XHTML"),
          occurrence: N("replace_text: which match (1-based) when find occurs several times"),
          all: { type: "boolean", description: "replace_text: replace every match in the page text" },
          includeAttributes: { type: "boolean", description: "replace_text with all: also replace matches inside tags (attachment file names, link addresses)" },
          content: S("New content (markdown by default)"),
          contentFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
          keepHeading: { type: "boolean", description: "replace_section: keep the heading itself (default true)" },
        } } },
      dryRun: { type: "boolean", description: "Validate with Confluence and return a preview; nothing is saved" },
      versionMessage: S("Version comment"),
      minorEdit: { type: "boolean", description: "Mark as minor edit (no notifications to watchers)" },
    }, ["pageId", "expectedVersion", "operations"]),
    describe: (i) => `${i.dryRun ? "Preview" : "Edit"} Confluence page ${i.pageId}: ` +
      (i.operations ?? []).map((o: any) => `${o.op}${o.section ? ` [${o.section}]` : ""}`).join(", ") +
      "\n\n" + (i.operations ?? []).map((o: any) => "- " + String(o.content ?? o.replace ?? "").slice(0, 200)).join("\n"),
    async run(c, i, signal) {
      const expected = expectedVersionOf(i);
      const cur = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }, c.site), "storage", signal);
      const stale = staleRead(cur, expected, i.expectedLastModified);
      if (stale) return stale;
      const before: string = cur.body.storage.value; // present: getPageOrBlog refuses an answer without the body
      let res;
      try { res = applyEdits(before, i.operations ?? []); }
      catch (e) { if (e instanceof EditError) return { ok: false, reason: "edit_failed", guidance: e.message }; throw e; }
      const check = await renderStorage(c, res.storage, signal);
      if (check.error) return { ok: false, reason: "invalid_storage", error: check.error,
        guidance: "The resulting XHTML does not render. Fix the content (well-formed XHTML, closed tags) and retry.", changes: res.changes };
      const notes = { ...lossReport(before, res.storage),
        ...(res.skipped.length ? { skipped: res.skipped, skippedNote: "replace_text all=true changed the page text only. These matches sit inside tags " +
          "(an attachment file name, a link address) and were left as they are, so images and links keep working. Set includeAttributes=true to change them too." } : {}),
        ...((await hasUnpublishedChanges(c, cur, signal)) ? { unpublishedChanges: UNPUBLISHED_ON_WRITE } : {}) };
      if (i.dryRun) return { ok: true, dryRun: true, baseVersion: cur.version?.number, changes: res.changes,
        storageChars: { before: before.length, after: res.storage.length }, ...notes };
      const p = await putBody(c, cur, res.storage, i.versionMessage, i.minorEdit, signal);
      return { ok: true, id: p.id, status: p.status, version: p.version?.number, lastModified: p.version?.createdAt, url: pageUrl(c.site, p),
        changes: res.changes.map(({ preview, ...x }) => x), ...notes,
        ...(headingsOf(before) !== headingsOf(res.storage) ? { sectionIdsChanged: "The headings changed, so section ids (s1, s2, …) now name different sections. " +
          "Read the outline again before another edit that uses a section id." } : {}),
        ...(cur.status === "draft" ? draftInfo(c.site, p) : {}) };
    },
  },
  {
    name: "confluence_copy_page", displayName: "Confluence: Copy / clone page", toolReferenceName: "confluenceCopy", readOnly: false,
    modelDescription: "Clone a Confluence page server-side. The content never passes through the chat, so it works for very large pages " +
      "(1 MB+, thousands of macros). Attachments, labels and content properties are copied by default, so images keep working. " +
      "Options: keepSections (copy only these sections, by id from outline or exact heading text, in the given order); " +
      "operations (same edit operations as confluence_edit_page, applied to the copy before it is created, e.g. replace_text of a version string; " +
      "section ids in them are those of the source page, and with keepSections they must be among the kept sections); " +
      "includeChildren (copy the whole page tree; titles get titlePrefix or titleSearch→titleReplace; cannot be combined with keepSections/operations). " +
      "Destination: parentId or spaceKey; default is next to the source (same parent). If the title already exists Confluence appends \" (2)\"; the returned title is the real one. " +
      "Use dryRun=true to validate and preview without creating. A tree copy runs as a background task: if it is still running, call again with taskId.",
    inputSchema: obj({
      pageId: S("Source page id"), url: S("Source Confluence Cloud page URL"),
      title: S("Title of the new page (single-page copy). Default: '<source title> (copy)'"),
      parentId: S("Destination parent page id"), spaceKey: S("Destination space key (copied to the space root)"),
      keepSections: { type: "array", items: { type: "string" }, description: "Copy only these sections (ids like s3 or heading text)" },
      keepPreamble: { type: "boolean", description: "With keepSections: also keep content before the first heading (default false)" },
      operations: { type: "array", description: "Edit operations applied to the copy (see confluence_edit_page)", items: { type: "object" } },
      includeChildren: { type: "boolean", description: "Copy the page and all its descendants" },
      titlePrefix: S("Tree copy: prefix for every copied title (default 'Copy of ' when copying into the same space)"),
      titleSearch: S("Tree copy: text to replace in every copied title"), titleReplace: S("Tree copy: replacement text"),
      copyAttachments: { type: "boolean", description: "Default true" }, copyLabels: { type: "boolean", description: "Default true" },
      copyPermissions: { type: "boolean", description: "Default false (restrictions are not copied)" },
      dryRun: { type: "boolean", description: "Single-page copy: validate and preview, create nothing" },
      taskId: S("Check the status of a running tree copy (other inputs are ignored)"),
    }),
    describe: (i) => i.taskId ? `Check copy task ${i.taskId}` :
      `${i.dryRun ? "Preview copy of" : "Copy"} Confluence page ${i.pageId ?? i.url}${i.includeChildren ? " WITH ALL CHILD PAGES" : ""}` +
      ` → ${i.parentId ? `under page ${i.parentId}` : i.spaceKey ? `space ${i.spaceKey}` : "next to the source"}` +
      (i.title ? ` as "${i.title}"` : "") + (i.keepSections?.length ? `\n\nSections: ${i.keepSections.join(", ")}` : "") +
      (i.operations?.length ? `\n\nThen: ${i.operations.map((o: any) => o.op).join(", ")}` : ""),
    async run(c, i, signal) {
      if (i.taskId) return longTaskStatus(c, i.taskId, signal, 0);
      const srcId = pageIdFrom(i, c.site);
      const flags = { copyAttachments: i.copyAttachments ?? true, copyLabels: i.copyLabels ?? true, copyProperties: true,
        copyPermissions: i.copyPermissions ?? false, copyCustomContents: true };
      const transform = !!(i.keepSections?.length || i.operations?.length);
      const src = await getPageOrBlog(c, srcId, transform || i.dryRun ? "storage" : undefined, signal);
      // destination
      let destination: { type: string; value: string };
      let destSpaceId: string | undefined;
      if (i.parentId) {
        destination = { type: "parent_page", value: String(i.parentId) };
        destSpaceId = (await c.request("GET", `/wiki/api/v2/pages/${encodeURIComponent(i.parentId)}`, { signal })).spaceId;
      } else if (i.spaceKey) {
        destination = { type: "space", value: i.spaceKey };
        destSpaceId = await spaceIdFromKey(c, i.spaceKey);
      } else if (src.parentId && src._kind === "page") {
        destination = { type: "parent_page", value: String(src.parentId) }; destSpaceId = src.spaceId;
      } else {
        const sp = await c.request("GET", `/wiki/api/v2/spaces/${src.spaceId}`, { signal });
        destination = { type: "space", value: sp.key }; destSpaceId = src.spaceId;
      }
      const sameSpace = destSpaceId === src.spaceId;

      if (i.includeChildren) {
        if (transform) return { ok: false, reason: "unsupported", guidance: "keepSections/operations cannot be combined with includeChildren. Copy the tree, then use confluence_edit_page on the new pages." };
        if (destination.type !== "parent_page") return { ok: false, reason: "parent_required", guidance: "A tree copy needs parentId (destination parent page)." };
        const titleOptions = (i.titleSearch || i.titlePrefix || sameSpace)
          ? { prefix: i.titlePrefix ?? (i.titleSearch ? undefined : "Copy of "), search: i.titleSearch, replace: i.titleReplace } : undefined;
        if (i.dryRun) return { ok: true, dryRun: true, mode: "tree", source: { id: src.id, title: src.title }, destination, titleOptions, ...flags };
        const t = await c.request("POST", `/wiki/rest/api/content/${src.id}/pagehierarchy/copy`, { signal, body: {
          ...flags, copyDescendants: true, destinationPageId: destination.value, titleOptions } });
        return longTaskStatus(c, t.id, signal, 60);
      }

      // single page
      let body: string | undefined;
      let changes: unknown, kept: unknown;
      if (transform) {
        const s0: string = src.body?.storage?.value ?? "";
        let s = s0, ops: any[] | undefined = i.operations;
        try {
          if (i.keepSections?.length) {
            const parts = i.keepSections.map((sel: string) => sectionStorage(s0, sel));
            kept = parts.map((p: any) => ({ id: p.section.id, title: p.section.title, chars: p.storage.length }));
            const src = outline(s0);
            const pre = i.keepPreamble && src[0] ? s0.slice(0, src[0].start) : "";
            s = pre + parts.map((p: any) => p.storage).join("");
            // Section ids in operations are those of the source page as it was read. In the trimmed body the same sections
            // have other ids (s6 may now be s4), so they are translated; an id that was not kept is an error, not another section.
            const now = outline(s), map = new Map<string, string>();
            let offset = pre.length;
            for (const part of parts) {
              for (const x of src) {
                if (x.start < part.section.start || x.start >= part.section.end || map.has(x.id)) continue;
                const hit = now.find((n) => n.start === offset + x.start - part.section.start);
                if (hit) map.set(x.id, hit.id);
              }
              offset += part.storage.length;
            }
            ops = (ops ?? []).map((o: any, k: number) => {
              const sel = typeof o?.section === "string" ? o.section.trim() : "";
              if (!/^s\d+$/.test(sel)) return o;
              const to = map.get(sel);
              if (!to) throw new EditError(`operation #${k + 1} (${o.op}): section ${sel} of the source page is not among the kept sections (${i.keepSections.join(", ")}).`);
              return { ...o, section: to };
            });
          }
          if (ops?.length) { const r = applyEdits(s, ops); s = r.storage; changes = r.changes.map(({ preview, ...x }) => x); }
        } catch (e) { if (e instanceof EditError) return { ok: false, reason: "edit_failed", guidance: e.message }; throw e; }
        const check = await renderStorage(c, s, signal);
        if (check.error) return { ok: false, reason: "invalid_storage", error: check.error, guidance: "The transformed body does not render; fix the operations." };
        body = numberTasks(s);
      }
      const title = i.title ?? `${src.title} (copy)`;
      if (i.dryRun) return { ok: true, dryRun: true, mode: "single", source: { id: src.id, title: src.title, storageChars: src.body?.storage?.value?.length },
        destination, title, newStorageChars: body?.length ?? src.body?.storage?.value?.length, keptSections: kept, changes, ...flags };
      let r;
      try {
        r = await c.request("POST", `/wiki/rest/api/content/${src.id}/copy`, { signal, body: {
          ...flags, destination, pageTitle: title, ...(body !== undefined ? { body: { storage: { value: body, representation: "storage" } } } : {}) } });
      } catch (e) {
        if (e instanceof AtlassianError && /title/i.test(e.message)) e.guidance = "Title problem in the destination space; choose another title.";
        throw e;
      }
      const att = flags.copyAttachments ? await c.request("GET", `/wiki/api/v2/pages/${r.id}/attachments`, { signal, query: { limit: 250 } }).catch(() => undefined) : undefined;
      return { ok: true, id: r.id, title: r.title, ...(r.title !== title ? { note: `Title "${title}" was taken; Confluence used "${r.title}".` } : {}), version: r.version?.number, url: r._links?.webui ? `${c.site}/wiki${r._links.webui}` : undefined,
        attachmentsCopied: att?.results?.length, keptSections: kept, changes };
    },
  },
  {
    name: "confluence_create_page", displayName: "Confluence: Create page", toolReferenceName: "confluenceCreate", readOnly: false,
    modelDescription: "Create a Confluence page as an UNPUBLISHED DRAFT. Nothing is published until the user opens the draft in Confluence " +
      "and presses Publish; this tool cannot publish, so give the user the returned url. body is markdown by default (headings, lists, tables, " +
      "links, code blocks → code macro); set bodyFormat=storage to send Confluence XHTML (for macros/panels). Give spaceKey (or spaceId) and " +
      "optionally parentId (a page or a folder). The draft can still be changed with confluence_edit_page / confluence_update_page. " +
      "Live docs cannot be created here: they have no draft step.",
    inputSchema: obj({ spaceKey: S("Space key"), spaceId: S("Space id"), parentId: S("Parent page or folder id"),
      title: S("Page title"), body: S("Page body (markdown by default)"),
      bodyFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }) }, ["title", "body"]),
    describe: (i) => `Create DRAFT page "${i.title}" in ${i.spaceKey ?? i.spaceId ?? `parent ${i.parentId}`} (not published)`,
    async run(c, i, signal) {
      if (i.liveDoc) throw new AtlassianError(400, "This tool cannot create a live doc.",
        "A live doc is visible the moment it is created, with no draft to review. Create a page instead (saved as a draft), or ask the user to create the live doc in Confluence.");
      const storage = numberTasks(toStorage(i.body, i.bodyFormat));
      let spaceId = i.spaceId;
      if (!spaceId && i.spaceKey) spaceId = await spaceIdFromKey(c, i.spaceKey);
      if (!spaceId && i.parentId) spaceId = await spaceIdOfParent(c, String(i.parentId), signal);
      if (!spaceId) throw new AtlassianError(400, "Provide spaceKey, spaceId or parentId.", "");
      const p = await c.request("POST", "/wiki/api/v2/pages", { signal, body: { spaceId, parentId: i.parentId, title: i.title,
        status: "draft", body: { representation: "storage", value: storage } } });
      if (!p || typeof p !== "object" || p.id === undefined || p.id === null)
        throw new AtlassianError(502, "Confluence answered the create with something other than the new page",
          "It is not known whether the draft was created. Tell the user to check their drafts in Confluence before retrying.");
      return { ok: true, id: p.id, status: p.status, version: p.version?.number, lastModified: p.version?.createdAt, url: pageUrl(c.site, p), ...draftInfo(c.site, p) };
    },
  },
  {
    name: "confluence_create_content", displayName: "Confluence: Create folder / whiteboard / database", toolReferenceName: "confluenceCreateContent", readOnly: false,
    modelDescription: "Create an empty folder, whiteboard or database in the Confluence content tree (for pages use confluence_create_page). " +
      "Give spaceKey (or spaceId) and optionally parentId (a page or a folder). A whiteboard can start from a template (templateKey). " +
      "The content of whiteboards and databases cannot be read or edited through the API.",
    inputSchema: obj({ type: S("What to create", { enum: ["folder", "whiteboard", "database"] }), title: S("Title"),
      spaceKey: S("Space key"), spaceId: S("Space id"), parentId: S("Parent page or folder id"),
      templateKey: S("Whiteboard template, e.g. kanban-board, flow-chart, simple-retrospective, swot-analysis, timeline") }, ["type", "title"]),
    describe: (i) => `Create ${i.type} "${i.title}" in ${i.spaceKey ?? i.spaceId ?? `parent ${i.parentId}`}`,
    async run(c, i, signal) {
      const coll = ({ folder: "folders", whiteboard: "whiteboards", database: "databases" } as Record<string, string>)[i.type];
      if (!coll) throw new AtlassianError(400, "type must be folder, whiteboard or database.", "For pages use confluence_create_page.");
      let spaceId = i.spaceId;
      if (!spaceId && i.spaceKey) spaceId = await spaceIdFromKey(c, i.spaceKey);
      if (!spaceId && i.parentId) spaceId = await spaceIdOfParent(c, String(i.parentId), signal);
      if (!spaceId) throw new AtlassianError(400, "Provide spaceKey, spaceId or parentId.", "");
      const r = await c.request("POST", `/wiki/api/v2/${coll}`, { signal, body: { spaceId, parentId: i.parentId, title: i.title,
        ...(i.type === "whiteboard" && i.templateKey ? { templateKey: i.templateKey } : {}) } });
      return { ok: true, id: r.id, type: r.type ?? i.type, title: r.title, parentId: r.parentId, url: pageUrl(c.site, r) };
    },
  },
  {
    name: "confluence_update_page", displayName: "Confluence: Replace page body", toolReferenceName: "confluenceUpdate", readOnly: false,
    modelDescription: "Rename a Confluence page, or replace its WHOLE body. To rename, give title and leave body out: the body stays as it is. " +
      "To rewrite a page completely give body (markdown by default or bodyFormat=storage); for any smaller change use confluence_edit_page. " +
      "Rich elements not in your body are lost (macros, images, @mentions; the result lists what was removed); an empty body is refused. " +
      "expectedVersion is required: the version returned by your last read; if the page changed since, the update is refused and you must read it again. " +
      "For an unpublished draft also pass expectedLastModified (lastModified of your last read). " +
      "An unpublished draft stays a draft: this tool cannot publish, the user does that in Confluence.",
    inputSchema: obj({ pageId: S("Page id"), body: S("New full body. Leave out to change only the title"), bodyFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
      title: S("New title (optional)"), expectedVersion: N("Version returned by your last read of the page; the update is refused if the page changed since"),
      expectedLastModified: S("Unpublished drafts only: lastModified returned by your last read of the draft; the update is refused if the draft was saved since"),
      versionMessage: S("Version comment") }, ["pageId", "expectedVersion"]),
    describe: (i) => (i.body === undefined || i.body === null ? `RENAME Confluence page ${i.pageId}` : `REPLACE whole body of Confluence page ${i.pageId}`) +
      (i.title ? ` → "${i.title}"` : ""),
    async run(c, i, signal) {
      if (i.publish) throw new AtlassianError(400, "This tool cannot publish a draft.",
        "Publishing is done by the user: tell them to open the draft in Confluence and press Publish. To change the draft's content, call again without publish.");
      const rename = i.body === undefined || i.body === null; // no body: only the title changes
      const title = typeof i.title === "string" && i.title.trim() ? i.title.trim() : undefined;
      if (rename ? !title : typeof i.body !== "string")
        throw new AtlassianError(400, "Provide body (the new full body of the page), or only title to rename the page.", "");
      // An empty body is what a rename used to send: it saved the page with nothing in it and answered ok.
      if (!rename && !i.body.trim()) throw new AtlassianError(400, "body is empty: saving it would erase the whole page. Nothing was changed.",
        "To change only the title, leave body out. Emptying a page is left to the user in Confluence.");
      const expected = expectedVersionOf(i);
      const storage = rename ? undefined : toStorage(i.body, i.bodyFormat);
      const cur = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }, c.site), "storage", signal);
      const stale = staleRead(cur, expected, i.expectedLastModified);
      if (stale) return stale;
      const before: string = cur.body.storage.value;
      const notes = { ...(storage === undefined ? { renamedOnly: "Only the title was changed; the body is as it was." } : lossReport(before, storage)),
        ...((await hasUnpublishedChanges(c, cur, signal)) ? { unpublishedChanges: UNPUBLISHED_ON_WRITE } : {}) };
      const p = await putBody(c, cur, storage ?? before, i.versionMessage, false, signal, title);
      return { ok: true, id: p.id, status: p.status, title: p.title, version: p.version?.number, lastModified: p.version?.createdAt, url: pageUrl(c.site, p),
        ...notes, ...(cur.status === "draft" ? draftInfo(c.site, p) : {}) };
    },
  },
  {
    name: "confluence_add_comment", displayName: "Confluence: Add comment", toolReferenceName: "confluenceComment", readOnly: false,
    modelDescription: "Comment on a Confluence page or blog post. body is markdown by default or bodyFormat=storage. Three modes: " +
      "footer comment (pageId only); reply to an existing footer or inline comment (parentCommentId, from confluence_get_comments); " +
      "inline comment anchored to text on the page (pageId + inlineText: plain text exactly as shown on the page, within one paragraph, not inside a code block; " +
      "inlineOccurrence picks which match when the text appears several times).",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL); not needed for a reply"), body: S("Comment text"),
      bodyFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
      parentCommentId: S("Reply to this comment id"),
      inlineText: S("Make it an inline comment on this text of the page"),
      inlineOccurrence: N("Which occurrence of inlineText to anchor to (1-based, default 1)") }, ["body"]),
    describe: (i) => (i.parentCommentId ? `Reply to Confluence comment ${i.parentCommentId}`
      : i.inlineText ? `Inline comment on Confluence page ${i.pageId} at "${String(i.inlineText).slice(0, 80)}"`
      : `Comment on Confluence page ${i.pageId}`) + `:\n\n${String(i.body).slice(0, 500)}`,
    async run(c, i, signal) {
      const body = { representation: "storage", value: numberTasks(toStorage(i.body, i.bodyFormat)) };
      if (i.parentCommentId) { // the footer endpoint accepts replies to footer and inline comments alike
        const r = await c.request("POST", "/wiki/api/v2/footer-comments", { signal, body: { parentCommentId: String(i.parentCommentId), body } });
        return { ok: true, commentId: r.id, replyTo: r.parentCommentId ?? i.parentCommentId, pageId: r.pageId ?? r.blogPostId };
      }
      if (!i.pageId) throw new AtlassianError(400, "Provide pageId (or parentCommentId for a reply).", "");
      const target = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }, c.site), i.inlineText ? "storage" : undefined, signal);
      const on = { [target._kind === "blogpost" ? "blogPostId" : "pageId"]: target.id };
      if (!i.inlineText) {
        const r = await c.request("POST", "/wiki/api/v2/footer-comments", { signal, body: { ...on, body } });
        return { ok: true, commentId: r.id, on: target._kind };
      }
      const matches = countMatches(storageText(target.body?.storage?.value ?? ""), i.inlineText);
      const index = Math.max(1, Math.floor(i.inlineOccurrence ?? 1)) - 1;
      if (!matches || index >= matches) return { ok: false, reason: matches ? "occurrence_out_of_range" : "text_not_found", matches,
        guidance: "inlineText must be plain text exactly as it appears on the page (no markdown / XHTML). Read the section with confluence_get_page and copy a short phrase." };
      try {
        const r = await c.request("POST", "/wiki/api/v2/inline-comments", { signal, body: { ...on, body,
          inlineCommentProperties: { textSelection: i.inlineText, textSelectionMatchCount: matches, textSelectionMatchIndex: index } } });
        return { ok: true, commentId: r.id, on: target._kind, kind: "inline", highlighted: i.inlineText, occurrence: index + 1, matches };
      } catch (e) {
        if (e instanceof AtlassianError && e.status === 400) e.guidance = `Confluence could not anchor the comment to "${String(i.inlineText).slice(0, 60)}" ` +
          `(found ${matches} match(es) in the page text). Use a shorter phrase that sits inside one paragraph; text inside code blocks cannot be commented.`;
        throw e;
      }
    },
  },
  {
    name: "confluence_set_labels", displayName: "Confluence: Add / remove labels", toolReferenceName: "confluenceLabels", readOnly: false,
    modelDescription: "Add and/or remove labels on a Confluence page or blog post. Labels are lower-case words without spaces. Returns the labels after the change.",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"),
      add: { type: "array", items: { type: "string" }, description: "Labels to add" },
      remove: { type: "array", items: { type: "string" }, description: "Labels to remove" } }, ["pageId"]),
    describe: (i) => `Labels on Confluence page ${i.pageId}:` + (i.add?.length ? ` add ${i.add.join(", ")}` : "") + (i.remove?.length ? ` remove ${i.remove.join(", ")}` : ""),
    async run(c, i, signal) {
      const clean = (a: unknown) => (Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter(Boolean);
      const add = clean(i.add), remove = clean(i.remove);
      if (!add.length && !remove.length) throw new AtlassianError(400, "Provide add and/or remove.", "");
      const spaced = add.filter((x) => /\s/.test(x)); // Confluence would silently split "a b" into two labels
      if (spaced.length) throw new AtlassianError(400, `Labels cannot contain spaces: ${spaced.map((x) => `"${x}"`).join(", ")}`, "Use a hyphen instead, e.g. release-notes.");
      const id = encodeURIComponent(pageIdFrom({ pageId: i.pageId }, c.site));
      if (add.length) await c.request("POST", `/wiki/rest/api/content/${id}/label`, { signal, body: add.map((name) => ({ prefix: "global", name })) });
      const notPresent: string[] = [];
      for (const name of remove) {
        try { await c.request("DELETE", `/wiki/rest/api/content/${id}/label`, { signal, query: { name } }); }
        catch (e) { if (e instanceof AtlassianError && (e.status === 404 || e.status === 400)) notPresent.push(name); else throw e; }
      }
      const p = await getPageOrBlog(c, decodeURIComponent(id), undefined, signal, { "include-labels": true });
      return { ok: true, id: p.id, labels: (p.labels?.results ?? []).map((l: any) => l.name), ...(notPresent.length ? { notPresent } : {}) };
    },
  },
  {
    name: "confluence_move_page", displayName: "Confluence: Move page", toolReferenceName: "confluenceMove", readOnly: false,
    modelDescription: "Move a Confluence page (with its children) in the page tree. position=append (default) makes it the last child of targetId; " +
      "before / after place it next to targetId as a sibling. The target may be a folder (append) or in another space. The page id does not change.",
    inputSchema: obj({ pageId: S("Page to move (id or Cloud URL)"), targetId: S("Target page id / Cloud URL, or a folder id"),
      position: S("append (default), before or after", { enum: ["append", "before", "after"] }) }, ["pageId", "targetId"]),
    describe: (i) => `MOVE Confluence page ${i.pageId} ${i.position === "before" || i.position === "after" ? `${i.position} page` : "under page"} ${i.targetId}`,
    async run(c, i, signal) {
      const id = pageIdFrom({ pageId: i.pageId }, c.site), target = pageIdFrom({ pageId: i.targetId }, c.site);
      const position = i.position ?? "append";
      if (!["append", "before", "after"].includes(position)) throw new AtlassianError(400, "position must be append, before or after.", "");
      await c.request("PUT", `/wiki/rest/api/content/${encodeURIComponent(id)}/move/${position}/${encodeURIComponent(target)}`, { signal });
      const p = await c.request("GET", `/wiki/api/v2/pages/${encodeURIComponent(id)}`, { signal });
      return { ok: true, id: p.id, title: p.title, position, targetId: target, parentId: p.parentId, spaceId: p.spaceId, url: pageUrl(c.site, p) };
    },
  },
  {
    name: "confluence_restore_version", displayName: "Confluence: Restore page version", toolReferenceName: "confluenceRestore", readOnly: false,
    modelDescription: "Roll a Confluence page or blog post back to an earlier version. Nothing is lost: the old content is saved as a NEW version on top " +
      "of the history. List versions with confluence_get_page_info and inspect one with confluence_get_page version=N first.",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"), version: N("Version number to restore"),
      message: S("Version comment (default: 'Restored version N')"),
      restoreTitle: { type: "boolean", description: "Also restore the title of that version (default false)" } }, ["pageId", "version"]),
    describe: (i) => `RESTORE Confluence page ${i.pageId} to version ${i.version}`,
    async run(c, i, signal) {
      const id = pageIdFrom({ pageId: i.pageId }, c.site);
      const versionNumber = Math.floor(Number(i.version));
      if (!(versionNumber >= 1)) throw new AtlassianError(400, "version must be a version number (1 or higher).", "List versions with confluence_get_page_info.");
      const r = await c.request("POST", `/wiki/rest/api/content/${encodeURIComponent(id)}/version`, { signal, body: {
        operationKey: "restore", params: { versionNumber, message: i.message ?? `Restored version ${versionNumber}`, restoreTitle: !!i.restoreTitle } } });
      return { ok: true, id, restoredFrom: versionNumber, version: r.number, url: `${c.site}/wiki/pages/viewpage.action?pageId=${id}` };
    },
  },
  {
    name: "confluence_upload_attachment", displayName: "Confluence: Upload attachment", toolReferenceName: "confluenceUpload", readOnly: false,
    modelDescription: "Upload a local file as an attachment of a Confluence page or blog post. If an attachment with the same name exists, " +
      "a new version of it is created. To show an uploaded image in the page, add storage XHTML " +
      "<ac:image><ri:attachment ri:filename=\"name.png\"/></ac:image> with confluence_edit_page (contentFormat=storage).",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"), filePath: S("Absolute path of the local file to upload"),
      fileName: S("Attachment name (default: the file's own name)"), comment: S("Attachment comment"),
      minorEdit: { type: "boolean", description: "Do not notify watchers (default true)" } }, ["pageId", "filePath"]),
    describe: (i) => `UPLOAD local file ${i.filePath} to Confluence page ${i.pageId}${i.fileName ? ` as "${i.fileName}"` : ""}`,
    async run(c, i, signal) {
      const id = pageIdFrom({ pageId: i.pageId }, c.site);
      const path = String(i.filePath ?? "");
      if (!isAbsolute(path)) throw new AtlassianError(400, "filePath must be an absolute path.", "Pass the full path of the file on this machine.");
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile()) throw new AtlassianError(400, `No file at ${path}`, "Check the path; folders cannot be uploaded.");
      if (info.size > MAX_UPLOAD_BYTES) throw new AtlassianError(400, `File is ${Math.round(info.size / 1048576)} MB; the tool uploads up to 100 MB.`, "Upload it in the Confluence UI instead.");
      const name = String(i.fileName ?? basename(path));
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(await readFile(path))], { type: MEDIA_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream" }), name);
      form.set("minorEdit", String(i.minorEdit ?? true));
      if (i.comment) form.set("comment", String(i.comment));
      const r = await c.request("PUT", `/wiki/rest/api/content/${encodeURIComponent(id)}/child/attachment`, { signal, form });
      const a = r.results?.[0] ?? r;
      return { ok: true, pageId: id, attachmentId: a.id, title: a.title, version: a.version?.number, bytes: info.size,
        ...(a.version?.number > 1 ? { replaced: `An attachment named "${a.title}" was already on this page: the upload became version ${a.version.number} of it, ` +
          "so every place that shows this file now shows the new one. Tell the user; the earlier file is kept in the attachment's history." } : {}),
        mediaType: a.metadata?.mediaType ?? a.extensions?.mediaType,
        downloadUrl: a._links?.download ? `${c.site}/wiki${a._links.download}` : undefined };
    },
  },
  // Deleting and archiving are left to the user in Confluence on purpose: there is no tool for them.

  // ===== Migration helper =====
  {
    name: "atlassian_resolve_link", displayName: "Atlassian: Resolve old/new link", toolReferenceName: "resolveLink", readOnly: true,
    modelDescription: "Translate a Jira or Confluence link, including links from the old Data Center site, to the current Cloud object. " +
      "Jira keys carry over (ABC-123 stays ABC-123). Confluence page ids do NOT carry over: links like /display/SPACE/Title are " +
      "resolved by space + title; links like viewpage.action?pageId=N are resolved by title only if a title is known.",
    inputSchema: obj({ url: S("Any Jira/Confluence URL (Cloud or old Data Center)"), title: S("Page title, if known (helps old pageId links)") }, ["url"]),
    describe: (i) => `Resolve link ${i.url}`,
    async run(c, i, signal) {
      const url = new URL(i.url);
      const legacy = (c.cfg.legacyDcUrls ?? []).some((b) => i.url.startsWith(b.replace(/\/+$/, "")));
      const origin = legacy ? "data-center" : url.origin === new URL(c.site).origin ? "cloud" : "unknown";
      // Jira issue
      const key = i.url.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/)?.[1] ?? url.searchParams.get("selectedIssue");
      if (key) {
        try {
          const is = await c.request("GET", `/rest/api/3/issue/${key}`, { signal, query: { fields: "summary,status" } });
          return { origin, kind: "jira_issue", key: is.key, summary: is.fields?.summary, status: is.fields?.status?.name, url: `${c.site}/browse/${is.key}` };
        } catch (e) {
          if (e instanceof AtlassianError && e.status === 404) return { origin, kind: "jira_issue", key, found: false, guidance: "Issue key not on Cloud (project may not be migrated or no permission)." };
          throw e;
        }
      }
      // Confluence /display/SPACE/Title  or /spaces/SPACE/pages/ID/Title
      const disp = url.pathname.match(/\/display\/([^/]+)\/([^/]+)/);
      const cloudPage = url.pathname.match(/\/spaces\/([^/]+)\/pages\/(\d+)/);
      const pageIdParam = url.searchParams.get("pageId");
      // A page id is only taken from a link of this site. On a link of any other site (another Cloud site, a Data Center
      // site that is not listed in legacyDcUrls) the same number names a different page here: such a link is resolved by title.
      if (cloudPage && origin === "cloud") {
        return { origin, kind: "confluence_page", pageId: cloudPage[2], spaceKey: cloudPage[1], url: i.url };
      }
      let spaceKey: string | undefined, title: string | undefined = i.title;
      if (disp) { spaceKey = decodeURIComponent(disp[1]); title ??= decodeURIComponent(disp[2].replace(/\+/g, " ")); }
      if (url.searchParams.get("spaceKey")) spaceKey = url.searchParams.get("spaceKey")!;
      if (url.searchParams.get("title")) title ??= url.searchParams.get("title")!;
      if (!title && pageIdParam && origin === "cloud") {
        return { origin, kind: "confluence_page", pageId: pageIdParam, url: i.url };
      }
      if (!title) return { origin, kind: "confluence_page", found: false, oldPageId: pageIdParam ?? cloudPage?.[2],
        guidance: origin === "unknown"
          ? `This link is on ${url.host}, not on ${new URL(c.site).host}: its page id names a different page on this site, so it is not used. ` +
            "Provide the page title (or search with confluence_search) to find the page here; if there is none, tell the user the link points to another site."
          : "Old Data Center page ids do not exist on Cloud. Provide the page title (or search with confluence_search) to find it." };
      const cql = `title = "${cqlEscape(title)}" AND type in (page, blogpost)` + (spaceKey ? ` AND space = "${cqlEscape(spaceKey)}"` : "");
      const r = await c.request("GET", "/wiki/rest/api/search", { signal, query: { cql, limit: 5 } });
      const matches = r.results.map((x: any) => ({ pageId: x.content?.id, title: x.title, space: x.resultGlobalContainer?.title, url: `${c.site}/wiki${x.url}` }));
      return { origin, kind: "confluence_page", found: matches.length > 0, matches, cql };
    },
  },
];
