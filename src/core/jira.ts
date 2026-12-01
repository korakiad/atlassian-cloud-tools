// Jira tools, shaped after Atlassian's own MCP server (same tool names and inputs where REST can do it).
// Rich text (description, environment, comments, text-area custom fields) is ADF in Jira REST v3, so it goes through the same
// HTML / markdown conversion as Confluence content. HTML is the default here in both directions; markdown is for plain text.
import type { AtlassianClient } from "./client";
import { N, O, S, bad, clamp, inp, obj, type Operation, type ToolDef } from "./types";
import { BodyError, formatOf, parseBody, renderBody, type BodyFormat } from "./adf/body";
import type { AdfNode } from "./adf/schema";

const enc = encodeURIComponent;

const ISSUE_FIELDS = ["summary", "status", "issuetype", "priority", "assignee", "reporter", "labels", "components", "fixVersions",
  "created", "updated", "duedate", "parent", "issuelinks", "resolution", "project"];
const RICH_SYSTEM_FIELDS = new Set(["description", "environment"]);

/** An issue key or id, or a Jira issue URL (…/browse/ABC-123, ?selectedIssue=ABC-123). */
export function issueKeyFrom(value: unknown): string {
  const raw = String(value ?? "").trim();
  const m = raw.match(/\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/) ?? raw.match(/[?&]selectedIssue=([A-Za-z][A-Za-z0-9_]*-\d+)/);
  const key = m ? m[1] : raw;
  if (!/^([A-Za-z][A-Za-z0-9_]*-\d+|\d+)$/.test(key)) throw bad("issueIdOrKey must be an issue key (ABC-123), an issue id, or a Jira issue URL.");
  return key;
}

const isDoc = (v: any): v is AdfNode => !!v && typeof v === "object" && v.type === "doc" && Array.isArray(v.content);
const rich = (v: unknown, format: BodyFormat) => (isDoc(v) ? renderBody(v, format).body : v ?? null);
const FORMAT_OUT = S("Format of rich-text bodies in the result: html (default) keeps everything (mentions, statuses, panels, media, tables); markdown is for plain reading and lists what it lost in lostFeatures.", { enum: ["html", "markdown"] });
const FORMAT_IN = S("Format of the text you send: html (default; the HTML of the format guide, plain text is fine too) or markdown (plain text formatting only).", { enum: ["html", "markdown"] });

function slimIssue(i: any, site: string, format: BodyFormat, extra: { ids: string[]; names: Record<string, string> }) {
  const f = i.fields ?? {};
  return {
    key: i.key, id: i.id, url: `${site}/browse/${i.key}`,
    summary: f.summary, project: f.project?.key, type: f.issuetype?.name, status: f.status?.name, statusCategory: f.status?.statusCategory?.key,
    priority: f.priority?.name, assignee: f.assignee ? { displayName: f.assignee.displayName, accountId: f.assignee.accountId } : null,
    reporter: f.reporter ? { displayName: f.reporter.displayName, accountId: f.reporter.accountId } : undefined,
    labels: f.labels, components: f.components?.map((x: any) => x.name), fixVersions: f.fixVersions?.map((x: any) => x.name),
    parent: f.parent?.key, resolution: f.resolution?.name, created: f.created, updated: f.updated, duedate: f.duedate,
    links: f.issuelinks?.map((l: any) => ({ type: l.inwardIssue ? l.type?.inward : l.type?.outward,
      key: (l.inwardIssue ?? l.outwardIssue)?.key, summary: (l.inwardIssue ?? l.outwardIssue)?.fields?.summary })),
    ...(f.description !== undefined ? { description: rich(f.description, format) } : {}),
    ...(f.environment !== undefined && f.environment !== null ? { environment: rich(f.environment, format) } : {}),
    ...(f.comment?.total !== undefined ? { commentCount: f.comment.total } : {}),
    ...(extra.ids.length ? { customFields: Object.fromEntries(extra.ids.filter((id) => !ISSUE_FIELDS.includes(id) && !RICH_SYSTEM_FIELDS.has(id) && id !== "comment")
      .map((id) => [extra.names[id] ?? id, rich(f[id], format)])) } : {}),
  };
}

/** Field names or ids → ids. Unknown names are an error that lists them: a field that is silently left out reads as an empty field. */
async function fieldIds(c: AtlassianClient, wanted: unknown): Promise<{ ids: string[]; names: Record<string, string> }> {
  const list = (Array.isArray(wanted) ? wanted : []).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) return { ids: [], names: {} };
  if (list.includes("*all")) return { ids: ["*all"], names: Object.fromEntries((await c.fields()).map((f) => [f.id, f.name])) };
  const r = await c.resolveFieldIds(list);
  if (r.unknown.length) throw bad(`Unknown Jira field(s): ${r.unknown.join(", ")}`, "List the fields of this site with the operation listJiraFields (through executeRead).");
  return { ids: r.ids, names: r.names };
}

/** { name or id: value } → { id: value } for a write. Text for a rich-text field is converted to ADF. */
async function writeFields(c: AtlassianClient, given: unknown, format: BodyFormat): Promise<Record<string, unknown>> {
  if (given === undefined || given === null) return {};
  if (typeof given !== "object" || Array.isArray(given)) throw bad("fields must be an object of field names (or ids) and values.");
  const keys = Object.keys(given);
  const all = await c.fields();
  const out: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const k of keys) {
    const f = all.find((x) => x.id === k) ?? all.find((x) => x.name.toLowerCase() === k.toLowerCase());
    if (!f) { unknown.push(k); continue; }
    const v = (given as any)[k];
    const richText = RICH_SYSTEM_FIELDS.has(f.id) || /:textarea$/.test(String((f.schema as any)?.custom ?? ""));
    out[f.id] = richText && typeof v === "string" ? (v === "" ? null : parseBody({ format, value: v }).doc) : v;
  }
  if (unknown.length) throw bad(`Unknown Jira field(s): ${unknown.join(", ")}`, "List the fields of this site with the operation listJiraFields (through executeRead).");
  return out;
}

const refuse = (reason: string, guidance: string) => ({ ok: false, reason, guidance });
const bodyRefusal = (e: unknown) => { if (e instanceof BodyError) return refuse("validation_failed", e.message + " Nothing was saved."); throw e; };

const getJiraIssue: ToolDef = {
  name: "getJiraIssue", displayName: "Jira: Get issue", toolReferenceName: "getJiraIssue", readOnly: true,
  modelDescription: "Get one Jira issue by key, id or URL: summary, type, status, priority, people, labels, links, description, and how many comments it has " +
    "(read the comments with listJiraIssueComments). fields adds other fields by name or id (e.g. [\"Story Points\", \"Sprint\"]); they come back under customFields. " +
    "Rich text comes as HTML by default, which keeps mentions, statuses, panels, tables and media and can be sent back to editJiraIssue unchanged.",
  inputSchema: obj({
    issueIdOrKey: S("Issue key (PROJ-123), numeric id, or a Jira issue URL"),
    fields: { type: "array", items: { type: "string" }, description: "Extra fields to return, by name or id (e.g. \"Story Points\", \"customfield_10010\"). [\"*all\"] returns every field (large)." },
    expand: S("Jira expand tokens, comma-separated (e.g. changelog)"),
    responseContentFormat: FORMAT_OUT,
  }, ["issueIdOrKey"]),
  describe: (i) => `Read Jira issue ${i.issueIdOrKey}`,
  async run(c, i, signal) {
    const key = issueKeyFrom(i.issueIdOrKey), format = formatOf(i.responseContentFormat);
    const extra = await fieldIds(c, i.fields);
    const all = extra.ids.includes("*all");
    const issue = await c.request("GET", `/rest/api/3/issue/${enc(key)}`, { signal, query: {
      fields: all ? "*all" : [...ISSUE_FIELDS, "description", "environment", "comment", ...extra.ids].join(","), expand: i.expand } });
    const shown = all ? { ids: Object.keys(issue.fields ?? {}).filter((id) => issue.fields[id] !== null), names: extra.names } : extra;
    return { ...slimIssue(issue, c.site, format, shown), ...(issue.changelog ? { changelog: issue.changelog } : {}) };
  },
};

const searchJiraIssuesUsingJql: ToolDef = {
  name: "searchJiraIssuesUsingJql", displayName: "Jira: Search issues (JQL)", toolReferenceName: "searchJiraIssuesUsingJql", readOnly: true,
  modelDescription: "Search Jira issues with JQL, e.g. project = PROJ AND status = \"In Progress\" ORDER BY updated DESC, or across projects: text ~ \"rollback\" AND updated >= -30d. " +
    "JQL must be bounded (a project, a date range, an assignee …). Users are named by accountId: use currentUser() or look one up with the operation lookupJiraAccountId. " +
    "Returns a compact row per issue; fields adds fields by name or id (add \"description\" to get descriptions). Page with nextPageToken until isLast is true. For one known issue use getJiraIssue.",
  inputSchema: obj({
    jql: S("JQL query"),
    fields: { type: "array", items: { type: "string" }, description: "Extra fields per issue, by name or id (e.g. \"description\", \"Story Points\")" },
    maxResults: N("Issues per page (1-100, default 50)"),
    nextPageToken: S("Token of a previous result, for the next page"),
    responseContentFormat: FORMAT_OUT,
  }, ["jql"]),
  describe: (i) => `Search Jira: ${i.jql}`,
  async run(c, i, signal) {
    if (typeof i.jql !== "string" || !i.jql.trim()) throw bad("jql is required.");
    const format = formatOf(i.responseContentFormat);
    const extra = await fieldIds(c, i.fields);
    const r = await c.request("POST", "/rest/api/3/search/jql", { signal, body: {
      jql: i.jql, maxResults: clamp(i.maxResults, 1, 100, 50), nextPageToken: i.nextPageToken || undefined, fields: [...ISSUE_FIELDS, ...extra.ids] } });
    return { issues: (r.issues ?? []).map((x: any) => slimIssue(x, c.site, format, extra)), isLast: r.isLast ?? !r.nextPageToken, ...(r.nextPageToken ? { nextPageToken: r.nextPageToken } : {}) };
  },
};

const createJiraIssue: ToolDef = {
  name: "createJiraIssue", displayName: "Jira: Create issue", toolReferenceName: "createJiraIssue", readOnly: false,
  modelDescription: "Create a Jira issue. description is HTML by default (plain text is fine; for panels, tables, mentions and statuses use the HTML of the format guide: " +
    "executeRead name=getContentFormatGuide inputs={toolName:\"createJiraIssue\"}) or markdown with contentFormat=markdown. " +
    "additional_fields sets other fields by name or id in the shape Jira expects, e.g. {\"Story Points\": 8, \"components\": [{\"name\": \"Backend\"}]}. assignee is an accountId " +
    "(look it up with the operation lookupJiraAccountId). Issue types of a project: operation listJiraProjectIssueTypesMetadata.",
  inputSchema: obj({
    projectKey: S("Project key (e.g. PROJ)"), summary: S("Summary"), issueType: S("Issue type name (e.g. Task, Bug, Story, Epic)"),
    description: S("Description (HTML by default)"), contentFormat: FORMAT_IN,
    assignee: S("Account id of the assignee"), parent: S("Parent issue key (for sub-tasks and child issues)"), priority: S("Priority name (e.g. High)"),
    labels: { type: "array", items: { type: "string" }, description: "Labels" },
    additional_fields: O("Other fields: { field name or id: value in Jira's shape }"),
  }, ["projectKey", "summary", "issueType"]),
  describe: (i) => `Create ${i.issueType} in ${i.projectKey}: "${i.summary}"` + (i.description ? `\n\n${String(i.description).slice(0, 500)}` : ""),
  async run(c, i, signal) {
    let fields: Record<string, unknown>;
    try {
      const format = formatOf(i.contentFormat);
      fields = { ...(await writeFields(c, i.additional_fields, format)), project: { key: i.projectKey }, issuetype: { name: i.issueType }, summary: i.summary };
      if (typeof i.description === "string" && i.description) fields.description = parseBody({ format, value: i.description }).doc;
    } catch (e) { return bodyRefusal(e); }
    if (i.assignee) fields.assignee = { accountId: i.assignee };
    if (i.parent) fields.parent = { key: issueKeyFrom(i.parent) };
    if (i.priority) fields.priority = { name: i.priority };
    if (Array.isArray(i.labels)) fields.labels = i.labels;
    const r = await c.request("POST", "/rest/api/3/issue", { signal, body: { fields } });
    return { ok: true, key: r.key, id: r.id, url: `${c.site}/browse/${r.key}` };
  },
};

const editJiraIssue: ToolDef = {
  name: "editJiraIssue", displayName: "Jira: Edit issue", toolReferenceName: "editJiraIssue", readOnly: false,
  modelDescription: "Edit fields of a Jira issue. fields is { field name or id: new value }; every field is set, not appended (send the full list for labels, components …); null clears a field. " +
    "description and environment (and text-area custom fields) take text: HTML by default, or markdown with contentFormat=markdown. To change part of a rich description, read it with getJiraIssue (HTML), " +
    "change that HTML and send it back, so mentions, media and panels stay. assignee / reporter take { accountId }. Change the status with transitionJiraIssue.",
  inputSchema: obj({
    issueIdOrKey: S("Issue key (PROJ-123), id or URL"),
    fields: O("Fields to set: { field name or id: value }"),
    contentFormat: FORMAT_IN,
  }, ["issueIdOrKey", "fields"]),
  describe: (i) => `EDIT Jira issue ${i.issueIdOrKey}: ${Object.keys(i.fields ?? {}).join(", ")}` +
    (typeof i.fields?.description === "string" ? `\n\ndescription:\n${i.fields.description.slice(0, 500)}` : ""),
  async run(c, i, signal) {
    const key = issueKeyFrom(i.issueIdOrKey);
    let fields: Record<string, unknown>;
    try { fields = await writeFields(c, i.fields, formatOf(i.contentFormat)); } catch (e) { return bodyRefusal(e); }
    if (!Object.keys(fields).length) throw bad("fields is empty: name at least one field to set.");
    await c.request("PUT", `/rest/api/3/issue/${enc(key)}`, { signal, body: { fields } });
    return { ok: true, key, url: `${c.site}/browse/${key}`, updated: Object.keys(fields) };
  },
};

const transitionJiraIssue: ToolDef = {
  name: "transitionJiraIssue", displayName: "Jira: Transition issue", toolReferenceName: "transitionJiraIssue", readOnly: false,
  modelDescription: "Move a Jira issue through its workflow. Give transitionId, or transitionName (the name of the transition, or of the status it leads to); " +
    "list what is possible now with the operation listJiraIssueTransitions. fields sets fields the transition screen asks for (e.g. {\"resolution\": {\"name\": \"Done\"}}). " +
    "Returns the status the issue landed in. Add a comment with addOrEditJiraIssueComment, not here.",
  inputSchema: obj({
    issueIdOrKey: S("Issue key (PROJ-123), id or URL"),
    transitionId: S("Transition id (from listJiraIssueTransitions)"),
    transitionName: S("Name of the transition, or of the target status"),
    fields: O("Field values the transition needs"),
  }, ["issueIdOrKey"]),
  describe: (i) => `TRANSITION Jira issue ${i.issueIdOrKey} → ${i.transitionName ?? `transition ${i.transitionId}`}`,
  async run(c, i, signal) {
    const key = issueKeyFrom(i.issueIdOrKey);
    let id = i.transitionId ? String(i.transitionId) : undefined;
    if (!id) {
      const want = String(i.transitionName ?? "").trim().toLowerCase();
      if (!want) throw bad("Give transitionId or transitionName.");
      const r = await c.request("GET", `/rest/api/3/issue/${enc(key)}/transitions`, { signal });
      const t = r.transitions.find((x: any) => x.name.toLowerCase() === want) ?? r.transitions.find((x: any) => x.to?.name?.toLowerCase() === want);
      if (!t) return { ok: false, reason: "transition_not_available", guidance: "No transition with that name is possible for this issue right now. Nothing was changed.",
        available: r.transitions.map((x: any) => ({ id: x.id, name: x.name, to: x.to?.name })) };
      id = t.id;
    }
    await c.request("POST", `/rest/api/3/issue/${enc(key)}/transitions`, { signal, body: { transition: { id }, ...(i.fields ? { fields: await writeFields(c, i.fields, "html") } : {}) } });
    const after = await c.request("GET", `/rest/api/3/issue/${enc(key)}`, { signal, query: { fields: "status" } });
    return { ok: true, key, transitionId: id, status: after.fields?.status?.name, statusCategory: after.fields?.status?.statusCategory?.key };
  },
};

const slimComment = (x: any, format: BodyFormat) => ({ id: x.id, author: x.author ? { displayName: x.author.displayName, accountId: x.author.accountId } : undefined,
  created: x.created, updated: x.updated, ...(x.parentId ? { parentId: String(x.parentId) } : {}), ...(x.visibility ? { visibility: x.visibility } : {}),
  ...(x.jsdPublic !== undefined ? { jsdPublic: x.jsdPublic } : {}), body: rich(x.body, format) });

const addOrEditJiraIssueComment: ToolDef = {
  name: "addOrEditJiraIssueComment", displayName: "Jira: Add or edit comment", toolReferenceName: "addOrEditJiraIssueComment", readOnly: false,
  modelDescription: "Add a comment to a Jira issue, or edit one: omit commentId to add, pass one (from listJiraIssueComments) to replace that comment's whole body. " +
    "commentBody is HTML by default (plain text is fine; mentions, panels, tables: the HTML of the format guide) or markdown with contentFormat=markdown. " +
    "To edit a rich comment, read it as HTML, change it and send it back. Returns the commentId.",
  inputSchema: obj({
    issueIdOrKey: S("Issue key (PROJ-123), id or URL"),
    commentBody: S("The comment (HTML by default)"),
    commentId: S("Edit this existing comment instead of adding one"),
    contentFormat: FORMAT_IN,
    commentVisibility: O("Restrict who sees it: { \"type\": \"group\" | \"role\", \"value\": \"<name>\" }"),
  }, ["issueIdOrKey", "commentBody"]),
  describe: (i) => `${i.commentId ? `EDIT comment ${i.commentId} on` : "Comment on"} Jira issue ${i.issueIdOrKey}:\n\n${String(i.commentBody ?? "").slice(0, 500)}`,
  async run(c, i, signal) {
    const key = issueKeyFrom(i.issueIdOrKey);
    let body: AdfNode;
    try { body = parseBody({ format: formatOf(i.contentFormat), value: i.commentBody }).doc; } catch (e) { return bodyRefusal(e); }
    if (!body.content?.length) throw bad("commentBody is empty.");
    const payload = { body, ...(i.commentVisibility ? { visibility: i.commentVisibility } : {}) };
    const r = i.commentId
      ? await c.request("PUT", `/rest/api/3/issue/${enc(key)}/comment/${enc(String(i.commentId))}`, { signal, body: payload })
      : await c.request("POST", `/rest/api/3/issue/${enc(key)}/comment`, { signal, body: payload });
    return { ok: true, commentId: r.id, url: `${c.site}/browse/${key}?focusedCommentId=${r.id}` };
  },
};

const listJiraIssueComments: ToolDef = {
  name: "listJiraIssueComments", displayName: "Jira: List comments", toolReferenceName: "listJiraIssueComments", readOnly: true,
  modelDescription: "List the comments of a Jira issue, oldest first by default. Page with startAt until isLast is true; total is the full count. " +
    "A comment with parentId is a reply to that comment. Each comment reports a visibility restriction if it has one. Bodies come as HTML by default (keeps mentions, media, panels).",
  inputSchema: obj({
    issueIdOrKey: S("Issue key (PROJ-123), id or URL"),
    maxResults: N("Comments per page (1-100, default 50)"), startAt: N("Index of the first comment (default 0)"),
    orderBy: S("created (oldest first, default) or -created (newest first)", { enum: ["created", "-created", "+created"] }),
    responseContentFormat: FORMAT_OUT,
  }, ["issueIdOrKey"]),
  describe: (i) => `Read comments of Jira issue ${i.issueIdOrKey}`,
  async run(c, i, signal) {
    const key = issueKeyFrom(i.issueIdOrKey), format = formatOf(i.responseContentFormat);
    const r = await c.request("GET", `/rest/api/3/issue/${enc(key)}/comment`, { signal, query: { startAt: clamp(i.startAt, 0, 1e9, 0), maxResults: clamp(i.maxResults, 1, 100, 50), orderBy: i.orderBy } });
    const comments = (r.comments ?? []).map((x: any) => slimComment(x, format));
    return { key, total: r.total, startAt: r.startAt, isLast: (r.startAt ?? 0) + comments.length >= (r.total ?? 0), comments };
  },
};

export const JIRA_TOOLS: ToolDef[] = [getJiraIssue, searchJiraIssuesUsingJql, createJiraIssue, editJiraIssue, transitionJiraIssue, addOrEditJiraIssueComment, listJiraIssueComments];

export const JIRA_OPERATIONS: Operation[] = [
  {
    name: "listJiraIssueTransitions", product: "jira", tier: "read", description: "List the workflow transitions a Jira issue can take right now (id, name, target status). Pass an id or name to transitionJiraIssue.",
    inputs: [inp("issueIdOrKey", "string", "Issue key, id or URL", true)],
    async run(c, i, signal) {
      const r = await c.request("GET", `/rest/api/3/issue/${enc(issueKeyFrom(i.issueIdOrKey))}/transitions`, { signal, query: { expand: "transitions.fields" } });
      return { transitions: r.transitions.map((t: any) => ({ id: t.id, name: t.name, to: t.to?.name, toCategory: t.to?.statusCategory?.key,
        ...(t.fields && Object.keys(t.fields).length ? { fields: Object.fromEntries(Object.entries(t.fields).map(([k, f]: [string, any]) => [k, { name: f.name, required: f.required }])) } : {}) })) };
    },
  },
  {
    name: "lookupJiraAccountId", product: "jira", tier: "read", description: "Look up Jira users by display name or email and return their accountId. JQL, assignee and mentions need the accountId.",
    inputs: [inp("query", "string", "Name, display name or email", true), inp("maxResults", "number", "Max users (1-50, default 20)")],
    async run(c, i, signal) {
      const r = await c.request("GET", "/rest/api/3/user/search", { signal, query: { query: i.query, maxResults: clamp(i.maxResults, 1, 50, 20) } });
      return { users: r.filter((u: any) => u.accountType === "atlassian").map((u: any) => ({ accountId: u.accountId, displayName: u.displayName, email: u.emailAddress, active: u.active })) };
    },
  },
  {
    name: "listJiraIssueAssignableUsers", product: "jira", tier: "read", description: "List the users who can be assigned work in a project or on an issue.",
    inputs: [inp("project", "string", "Project key (or give issueKey)"), inp("issueKey", "string", "Issue key"), inp("query", "string", "Filter by name or email")],
    async run(c, i, signal) {
      if (!i.project && !i.issueKey) throw bad("Give project or issueKey.");
      const r = await c.request("GET", "/rest/api/3/user/assignable/search", { signal, query: { project: i.project, issueKey: i.issueKey, query: i.query, maxResults: 50 } });
      return { users: r.map((u: any) => ({ accountId: u.accountId, displayName: u.displayName, email: u.emailAddress, active: u.active })) };
    },
  },
  {
    name: "listJiraProjects", product: "jira", tier: "read", description: "Find the Jira projects the caller can see (key, name, type), optionally filtered by text.",
    inputs: [inp("query", "string", "Text in the project key or name"), inp("startAt", "number", "Index of the first project (default 0)"), inp("maxResults", "number", "Projects per call (1-100, default 50)")],
    async run(c, i, signal) {
      const r = await c.request("GET", "/rest/api/3/project/search", { signal, query: { query: i.query, startAt: clamp(i.startAt, 0, 1e9, 0), maxResults: clamp(i.maxResults, 1, 100, 50) } });
      return { projects: r.values.map((p: any) => ({ key: p.key, name: p.name, type: p.projectTypeKey, id: p.id })), total: r.total, isLast: r.isLast };
    },
  },
  {
    name: "listJiraProjectIssueTypesMetadata", product: "jira", tier: "read", description: "List the issue types that can be created in a Jira project (id, name, whether it is a sub-task).",
    inputs: [inp("projectIdOrKey", "string", "Project key or id", true)],
    async run(c, i, signal) {
      const r = await c.request("GET", `/rest/api/3/issue/createmeta/${enc(String(i.projectIdOrKey ?? ""))}/issuetypes`, { signal, query: { maxResults: 100 } });
      return { issueTypes: (r.issueTypes ?? r.values ?? []).map((t: any) => ({ id: t.id, name: t.name, subtask: t.subtask, description: t.description })) };
    },
  },
  {
    name: "getJiraIssueTypeMetaWithFields", product: "jira", tier: "read", description: "The fields of one issue type in a project, for creating issues: name, id, whether required, and allowed values where Jira lists them.",
    inputs: [inp("projectIdOrKey", "string", "Project key or id", true), inp("issueTypeId", "string", "Issue type id (from listJiraProjectIssueTypesMetadata)", true), inp("requiredFieldsOnly", "boolean", "Only required fields")],
    async run(c, i, signal) {
      const r = await c.request("GET", `/rest/api/3/issue/createmeta/${enc(String(i.projectIdOrKey ?? ""))}/issuetypes/${enc(String(i.issueTypeId ?? ""))}`, { signal, query: { maxResults: 200 } });
      return { fields: (r.fields ?? r.values ?? []).filter((f: any) => !i.requiredFieldsOnly || f.required).map((f: any) => ({ id: f.fieldId ?? f.key, name: f.name, required: f.required, type: f.schema?.type,
        ...(Array.isArray(f.allowedValues) && f.allowedValues.length ? { allowedValues: f.allowedValues.slice(0, 50).map((v: any) => v.name ?? v.value ?? v.key ?? v.id) } : {}) })) };
    },
  },
  {
    name: "listJiraFields", product: "jira", tier: "read", description: "List the Jira fields of this site (id, name, custom, type), optionally filtered by name. Custom field ids (customfield_NNNNN) differ per site, so look them up here. (Not part of Atlassian's own tool set.)",
    inputs: [inp("query", "string", "Case-insensitive text in the field name")],
    async run(c, i) {
      const q = String(i.query ?? "").toLowerCase();
      return { fields: (await c.fields()).filter((f) => !q || f.name.toLowerCase().includes(q)).map((f) => ({ id: f.id, name: f.name, custom: f.custom, type: f.schema?.type })) };
    },
  },
  {
    name: "getJiraCurrentUser", product: "jira", tier: "read", description: "The calling user's own Jira profile (accountId, name, email, time zone).",
    inputs: [],
    async run(c, _i, signal) {
      const me = await c.request("GET", "/rest/api/3/myself", { signal });
      return { accountId: me.accountId, displayName: me.displayName, email: me.emailAddress, timeZone: me.timeZone, locale: me.locale, active: me.active };
    },
  },
];

