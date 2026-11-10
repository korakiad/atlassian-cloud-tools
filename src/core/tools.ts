// Single source of truth for every tool: manifest metadata (package.json) + implementation.
// Endpoint choices follow what Atlassian's own Rovo MCP v2 uses (see atlassian-mcp-v2-re/FINDINGS-confluence.md).
import { AtlassianClient, AtlassianError } from "./client";
import { htmlToMarkdown } from "./format";
import { applyEdits, EditError, findSection, outline, sectionStorage, toStorage } from "./storage";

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
export function pageIdFrom(input: { pageId?: string; url?: string }): string {
  const raw = String(input.pageId ?? "").trim();
  if (/^\d+$/.test(raw)) return raw;
  const u = (raw || String(input.url ?? "")).trim();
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

/** v2 page, falling back to blog post. Adds _kind. */
async function getPageOrBlog(c: AtlassianClient, id: string, bodyFormat: "storage" | "view" | undefined, signal?: AbortSignal): Promise<any> {
  const q = bodyFormat ? { "body-format": bodyFormat } : undefined;
  try {
    return { ...(await c.request("GET", `/wiki/api/v2/pages/${encodeURIComponent(id)}`, { signal, query: q })), _kind: "page" };
  } catch (e) {
    if (!(e instanceof AtlassianError && e.status === 404)) throw e;
    try {
      return { ...(await c.request("GET", `/wiki/api/v2/blogposts/${encodeURIComponent(id)}`, { signal, query: q })), _kind: "blogpost" };
    } catch (e2) {
      if (!(e2 instanceof AtlassianError && e2.status === 404)) throw e2;
      throw new AtlassianError(404, `No page or blog post found with id ${id}`, e.guidance);
    }
  }
}

async function putBody(c: AtlassianClient, cur: any, storage: string, message?: string, minorEdit?: boolean, signal?: AbortSignal, title?: string) {
  const coll = cur._kind === "blogpost" ? "blogposts" : "pages";
  return c.request("PUT", `/wiki/api/v2/${coll}/${encodeURIComponent(cur.id)}`, { signal, body: {
    id: cur.id, status: "current", title: title ?? cur.title, body: { representation: "storage", value: storage },
    version: { number: (cur.version?.number ?? 0) + 1, message, minorEdit: !!minorEdit } } });
}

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
      "Confluence XHTML, which you need for exact replace_text edits with confluence_edit_page. Always note the returned version for edits.",
    inputSchema: obj({
      pageId: S("Numeric page or blog post id"), url: S("Confluence Cloud page / blog post URL or tiny link"),
      outline: { type: "boolean", description: "Return only the heading outline instead of the body. Items are [sectionId, level, title, chars]. " +
        "On huge pages only the top levels are shown; drill down with outlineUnder, filter with headingContains, page with outlineOffset." },
      outlineUnder: S("outline: list only the headings inside this section (id or heading text)"),
      headingContains: S("outline: only headings whose title contains this text (case-insensitive)"),
      maxLevel: N("outline: deepest heading level to include (1-6). Default: as deep as fits"),
      outlineOffset: N("outline: skip this many items (use nextOffset from the previous call)"),
      section: S("Section id from outline (e.g. s3) or exact heading text; returns only that section"),
      format: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
    }),
    describe: (i) => `Read Confluence page ${i.pageId ?? i.url}${i.outline ? " (outline)" : i.section ? ` § ${i.section}` : ""}`,
    async run(c, i, signal) {
      const id = pageIdFrom(i);
      const p = await getPageOrBlog(c, id, "storage", signal);
      const storage: string = p.body?.storage?.value ?? "";
      const meta = { id: p.id, type: p._kind, title: p.title, spaceId: p.spaceId, parentId: p.parentId, status: p.status,
        version: p.version?.number, lastModified: p.version?.createdAt, url: pageUrl(c.site, p), storageChars: storage.length };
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
        ? { hint: `Large page (${storage.length} storage chars): the body may be truncated. Use outline=true and read sections.` } : {};
      if (i.format === "storage") return { ...meta, section, ...hint, format: "storage", body: part };
      const view = await renderStorage(c, part, signal, p.id);
      return { ...meta, section, ...hint, format: "markdown", body: htmlToMarkdown(view.html) };
    },
  },
  {
    name: "confluence_list_children", displayName: "Confluence: List children", toolReferenceName: "confluenceChildren", readOnly: true,
    modelDescription: "List the direct children of a Confluence page or folder (id, type, title). Children can be pages, folders, " +
      "whiteboards, databases or embeds; only pages can be read with confluence_get_page. If nextCursor is returned there are more: call again with cursor.",
    inputSchema: obj({ pageId: S("Parent page id or Cloud page URL (a folder id works too)"),
      limit: N("Max children per call (1-250, default 100)"), cursor: S("nextCursor from a previous call") }, ["pageId"]),
    describe: (i) => `List children of page ${i.pageId}`,
    async run(c, i, signal) {
      const id = encodeURIComponent(pageIdFrom({ pageId: i.pageId }));
      const query = { limit: Math.min(Math.max(i.limit ?? 100, 1), 250), cursor: i.cursor };
      let r;
      try {
        r = await c.request("GET", `/wiki/api/v2/pages/${id}/direct-children`, { signal, query });
      } catch (e) { // not a page: the parent may be a folder
        if (!(e instanceof AtlassianError && e.status === 404)) throw e;
        try { r = await c.request("GET", `/wiki/api/v2/folders/${id}/direct-children`, { signal, query }); }
        catch (e2) { throw e2 instanceof AtlassianError && e2.status === 404 ? e : e2; }
      }
      const next = r._links?.next ? new URL("https://x" + r._links.next).searchParams.get("cursor") : undefined;
      return { children: r.results.map((x: any) => ({ id: x.id, type: x.type, title: x.title, status: x.status })),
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
      "replace_section {section, content, keepHeading=true} replaces everything under a heading; insert_before_section / insert_after_section / " +
      "append_to_section {section, content}; delete_section {section}; append / prepend {content}. section = id from outline (s3) or exact heading text. " +
      "content is markdown by default (code blocks become Confluence code macros) or contentFormat=storage for raw XHTML. " +
      "Pass expectedVersion from your last read. Use dryRun=true to validate and preview without saving.",
    inputSchema: obj({
      pageId: S("Page id"),
      expectedVersion: N("Version you read; the edit is refused if the page changed since"),
      operations: { type: "array", minItems: 1, maxItems: 25, description: "Edit operations, applied in order", items: {
        type: "object", required: ["op"], properties: {
          op: S("Operation", { enum: ["replace_text", "replace_section", "insert_before_section", "insert_after_section", "append_to_section", "delete_section", "append", "prepend"] }),
          section: S("Section id (s3) or exact heading text"),
          find: S("replace_text: exact storage XHTML to find"), replace: S("replace_text: replacement storage XHTML"),
          occurrence: N("replace_text: which match (1-based) when find occurs several times"),
          all: { type: "boolean", description: "replace_text: replace every match" },
          content: S("New content (markdown by default)"),
          contentFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
          keepHeading: { type: "boolean", description: "replace_section: keep the heading itself (default true)" },
        } } },
      dryRun: { type: "boolean", description: "Validate with Confluence and return a preview; nothing is saved" },
      versionMessage: S("Version comment"),
      minorEdit: { type: "boolean", description: "Mark as minor edit (no notifications to watchers)" },
    }, ["pageId", "operations"]),
    describe: (i) => `${i.dryRun ? "Preview" : "Edit"} Confluence page ${i.pageId}: ` +
      (i.operations ?? []).map((o: any) => `${o.op}${o.section ? ` [${o.section}]` : ""}`).join(", ") +
      "\n\n" + (i.operations ?? []).map((o: any) => "- " + String(o.content ?? o.replace ?? "").slice(0, 200)).join("\n"),
    async run(c, i, signal) {
      const cur = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }), "storage", signal);
      if (i.expectedVersion !== undefined && cur.version?.number !== i.expectedVersion)
        return { ok: false, reason: "version_conflict", currentVersion: cur.version?.number,
          guidance: "The page changed since you read it. Re-read (outline/section) and rebuild the operations on the latest version." };
      let res;
      try { res = applyEdits(cur.body?.storage?.value ?? "", i.operations ?? []); }
      catch (e) { if (e instanceof EditError) return { ok: false, reason: "edit_failed", guidance: e.message }; throw e; }
      const check = await renderStorage(c, res.storage, signal);
      if (check.error) return { ok: false, reason: "invalid_storage", error: check.error,
        guidance: "The resulting XHTML does not render. Fix the content (well-formed XHTML, closed tags) and retry.", changes: res.changes };
      if (i.dryRun) return { ok: true, dryRun: true, baseVersion: cur.version?.number, changes: res.changes,
        storageChars: { before: (cur.body?.storage?.value ?? "").length, after: res.storage.length } };
      const p = await putBody(c, cur, res.storage, i.versionMessage, i.minorEdit, signal);
      return { ok: true, id: p.id, version: p.version?.number, url: pageUrl(c.site, p), changes: res.changes.map(({ preview, ...x }) => x) };
    },
  },
  {
    name: "confluence_copy_page", displayName: "Confluence: Copy / clone page", toolReferenceName: "confluenceCopy", readOnly: false,
    modelDescription: "Clone a Confluence page server-side. The content never passes through the chat, so it works for very large pages " +
      "(1 MB+, thousands of macros). Attachments, labels and content properties are copied by default, so images keep working. " +
      "Options: keepSections (copy only these sections, by id from outline or exact heading text, in the given order); " +
      "operations (same edit operations as confluence_edit_page, applied to the copy before it is created, e.g. replace_text of a version string); " +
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
      const srcId = pageIdFrom(i);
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
        let s = s0;
        try {
          if (i.keepSections?.length) {
            const parts = i.keepSections.map((sel: string) => sectionStorage(s0, sel));
            kept = parts.map((p: any) => ({ id: p.section.id, title: p.section.title, chars: p.storage.length }));
            const first = outline(s0)[0];
            s = (i.keepPreamble && first ? s0.slice(0, first.start) : "") + parts.map((p: any) => p.storage).join("");
          }
          if (i.operations?.length) { const r = applyEdits(s, i.operations); s = r.storage; changes = r.changes.map(({ preview, ...x }) => x); }
        } catch (e) { if (e instanceof EditError) return { ok: false, reason: "edit_failed", guidance: e.message }; throw e; }
        const check = await renderStorage(c, s, signal);
        if (check.error) return { ok: false, reason: "invalid_storage", error: check.error, guidance: "The transformed body does not render; fix the operations." };
        body = s;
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
    modelDescription: "Create a Confluence page. body is markdown by default (headings, lists, tables, links, code blocks → code macro); " +
      "set bodyFormat=storage to send Confluence XHTML (for macros/panels). Give spaceKey (or spaceId) and optionally parentId.",
    inputSchema: obj({ spaceKey: S("Space key"), spaceId: S("Space id"), parentId: S("Parent page id"),
      title: S("Page title"), body: S("Page body (markdown by default)"),
      bodyFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }) }, ["title", "body"]),
    describe: (i) => `Create page "${i.title}" in ${i.spaceKey ?? i.spaceId ?? `parent ${i.parentId}`}`,
    async run(c, i, signal) {
      let spaceId = i.spaceId;
      if (!spaceId && i.spaceKey) spaceId = await spaceIdFromKey(c, i.spaceKey);
      if (!spaceId && i.parentId) spaceId = (await c.request("GET", `/wiki/api/v2/pages/${i.parentId}`, { signal })).spaceId;
      if (!spaceId) throw new AtlassianError(400, "Provide spaceKey, spaceId or parentId.", "");
      const p = await c.request("POST", "/wiki/api/v2/pages", { signal, body: { spaceId, parentId: i.parentId, title: i.title,
        status: "current", body: { representation: "storage", value: toStorage(i.body, i.bodyFormat) } } });
      return { ok: true, id: p.id, version: p.version?.number, url: pageUrl(c.site, p) };
    },
  },
  {
    name: "confluence_update_page", displayName: "Confluence: Replace page body", toolReferenceName: "confluenceUpdate", readOnly: false,
    modelDescription: "Replace the WHOLE body (and optionally title) of a Confluence page. Prefer confluence_edit_page for changes to existing pages; " +
      "use this only to rewrite a page completely. body is markdown by default or bodyFormat=storage. Rich elements not in your body are lost. " +
      "Pass expectedVersion from your last read.",
    inputSchema: obj({ pageId: S("Page id"), body: S("New full body"), bodyFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }),
      title: S("New title (optional)"), expectedVersion: N("Version number you based your edit on"), versionMessage: S("Version comment") }, ["pageId", "body"]),
    describe: (i) => `REPLACE whole body of Confluence page ${i.pageId}${i.title ? ` → "${i.title}"` : ""}`,
    async run(c, i, signal) {
      const cur = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }), undefined, signal);
      if (i.expectedVersion !== undefined && cur.version?.number !== i.expectedVersion)
        return { ok: false, reason: "version_conflict", currentVersion: cur.version?.number,
          guidance: "The page changed since you read it. Re-read with confluence_get_page and merge before updating." };
      const p = await putBody(c, cur, toStorage(i.body, i.bodyFormat), i.versionMessage, false, signal, i.title);
      return { ok: true, id: p.id, version: p.version?.number, url: pageUrl(c.site, p) };
    },
  },
  {
    name: "confluence_add_comment", displayName: "Confluence: Add comment", toolReferenceName: "confluenceComment", readOnly: false,
    modelDescription: "Add a footer comment to a Confluence page or blog post. body is markdown by default or bodyFormat=storage.",
    inputSchema: obj({ pageId: S("Page or blog post id (or its Cloud URL)"), body: S("Comment text"), bodyFormat: S("markdown (default) or storage", { enum: ["markdown", "storage"] }) }, ["pageId", "body"]),
    describe: (i) => `Comment on Confluence page ${i.pageId}:\n\n${String(i.body).slice(0, 500)}`,
    async run(c, i, signal) {
      const target = await getPageOrBlog(c, pageIdFrom({ pageId: i.pageId }), undefined, signal);
      const r = await c.request("POST", "/wiki/api/v2/footer-comments", { signal, body: {
        [target._kind === "blogpost" ? "blogPostId" : "pageId"]: target.id,
        body: { representation: "storage", value: toStorage(i.body, i.bodyFormat) } } });
      return { ok: true, commentId: r.id, on: target._kind };
    },
  },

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
      if (cloudPage && origin !== "data-center") {
        return { origin, kind: "confluence_page", pageId: cloudPage[2], spaceKey: cloudPage[1], url: i.url };
      }
      let spaceKey: string | undefined, title: string | undefined = i.title;
      if (disp) { spaceKey = decodeURIComponent(disp[1]); title ??= decodeURIComponent(disp[2].replace(/\+/g, " ")); }
      if (url.searchParams.get("spaceKey")) spaceKey = url.searchParams.get("spaceKey")!;
      if (url.searchParams.get("title")) title ??= url.searchParams.get("title")!;
      if (!title && pageIdParam && origin !== "data-center") {
        return { origin, kind: "confluence_page", pageId: pageIdParam, url: i.url };
      }
      if (!title) return { origin, kind: "confluence_page", found: false, oldPageId: pageIdParam,
        guidance: "Old Data Center page ids do not exist on Cloud. Provide the page title (or search with confluence_search) to find it." };
      const cql = `title = "${cqlEscape(title)}" AND type in (page, blogpost)` + (spaceKey ? ` AND space = "${cqlEscape(spaceKey)}"` : "");
      const r = await c.request("GET", "/wiki/rest/api/search", { signal, query: { cql, limit: 5 } });
      const matches = r.results.map((x: any) => ({ pageId: x.content?.id, title: x.title, space: x.resultGlobalContainer?.title, url: `${c.site}/wiki${x.url}` }));
      return { origin, kind: "confluence_page", found: matches.length > 0, matches, cql };
    },
  },
];
