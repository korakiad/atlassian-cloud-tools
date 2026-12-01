// Confluence tools, shaped after Atlassian's own MCP server: the same tool names, inputs and result shapes where REST can do it.
// Content is ADF end to end (read as atlas_doc_format, written as atlas_doc_format); HTML and markdown exist only at the edge.
// What this file adds on top of the REST calls are rules about the operation (the snapshot token, drafts, what may be written),
// never rules about what a page contains.
import { readFile, stat } from "fs/promises";
import { basename, extname, isAbsolute } from "path";
import { AtlassianClient, AtlassianError, type Query } from "./client";
import { B, N, O, S, bad, clamp, cursorOf, inp, obj, pick, type Operation, type ToolDef } from "./types";
import { BodyError, emptyDoc, formatOf, parseBody, renderBody, toDoc, type BodyFormat } from "./adf/body";
import { applyEdits, EditError } from "./adf/edits";
import { ensureIds } from "./adf/ids";
import { lostInMarkdown } from "./adf/markdown";
import type { AdfNode } from "./adf/schema";
import { nodeText, outline, summary } from "./adf/text";
import { adfToHtml } from "./adf/toHtml";

const enc = encodeURIComponent;
const ADF = "atlas_doc_format";

// ---------- ids and links ----------

/** Tiny link key (/wiki/x/{key}) → content id. The key is base64 of the id as little-endian bytes,
 *  with "/"→"-", "+"→"_" and the trailing zero bytes ("A"s) stripped. */
function tinyKeyToId(key: string): string | undefined {
  const b64 = key.replace(/-/g, "/").replace(/_/g, "+");
  if (!/^[A-Za-z0-9+/]{1,11}$/.test(b64)) return undefined;
  const buf = Buffer.from(b64.padEnd(11, "A") + "=", "base64");
  const id = buf.length === 8 ? buf.readBigUInt64LE(0).toString() : "0";
  return id === "0" ? undefined : id;
}

/** A numeric content id, a tiny link key, or a Confluence URL of this site → the content id. */
export function contentIdFrom(value: unknown, site?: string): string {
  const raw = String(value ?? "").trim();
  if (/^\d+$/.test(raw)) return raw;
  if (!raw) throw bad("Give the content id (a number) or the Confluence URL of the content.");
  // A link to another site carries an id of that site: on this site the same number is other content.
  const host = raw.match(/^(?:https?:)?\/\/([^/?#]+)/i)?.[1] ?? raw.match(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)(?=[/?#])/i)?.[1];
  const own = site ? new URL(site).host : undefined;
  if (host && own && host.toLowerCase() !== own.toLowerCase())
    throw bad(`This link is on ${host}, not on ${own}: its content id names something else on this site, so nothing was read or changed.`,
      "For a link from the old Data Center site use the operation resolveLegacyLink (through executeRead); otherwise find the content with searchConfluence.");
  const m = raw.match(/\/(?:pages|folder|whiteboard|database|embed)\/(\d+)/) ?? raw.match(/[?&](?:pageId|contentId|draftId)=(\d+)/) ??
    raw.match(/\/blog\/(?:\d{4}\/\d{1,2}\/\d{1,2}\/)?(\d+)(?=[/?#]|$)/) ?? raw.match(/\/edit(?:-v2)?\/(\d+)/);
  if (m) return m[1];
  const tiny = raw.match(/\/x\/([A-Za-z0-9_-]+)(?=[/?#]|$)/)?.[1] ?? (/^[A-Za-z0-9_-]{2,11}$/.test(raw) ? raw : undefined);
  const id = tiny && tinyKeyToId(tiny);
  if (id) return id;
  throw bad("This is not a content id or a Confluence content URL of this site.", "Find the content with searchConfluence and use its id.");
}

const idOf = (i: any, site: string) => contentIdFrom(pick(i, "contentId", "content_id", "content-id", "contentUrl", "content_url", "id"), site);
const webUrl = (site: string, p: any) => (p?._links?.webui ? `${site}/wiki${p._links.webui}` : undefined);

// ---------- reading pages and blog posts ----------

interface ReadOptions { body?: boolean; draft?: boolean; version?: number; labels?: boolean }

/** v2 page, falling back to blog post; adds _kind and _coll. A body that was asked for but is missing is an error, never an empty page:
 *  an edit built on it would save the page without its content. */
async function getDocContent(c: AtlassianClient, id: string, o: ReadOptions, signal?: AbortSignal): Promise<any> {
  const query: Query = { ...(o.body ? { "body-format": ADF } : {}), ...(o.draft ? { "get-draft": true } : {}), ...(o.version ? { version: o.version } : {}),
    ...(o.labels ? { "include-labels": true } : {}) };
  const get = async (coll: string, kind: string) => {
    const p = await c.request("GET", `/wiki/api/v2/${coll}/${enc(id)}`, { signal, query });
    if (!p || typeof p !== "object" || Array.isArray(p) || p.id === undefined || p.id === null)
      throw new AtlassianError(502, `Confluence did not return a ${kind} for id ${id}`, "Nothing was read and nothing was changed. Retry; if it happens again, tell the user.");
    if (o.body && typeof p.body?.[ADF]?.value !== "string")
      throw new AtlassianError(502, `Confluence returned ${kind} ${p.id} without its body`,
        "The body is missing from the answer, so the content was not read and nothing was changed. Do not treat it as empty. Retry; if it happens again, tell the user.");
    return { ...p, _kind: kind, _coll: coll };
  };
  try { return await get("pages", "page"); }
  catch (e) {
    if (!(e instanceof AtlassianError && e.status === 404)) throw e;
    try { return await get("blogposts", "blogpost"); }
    catch (e2) {
      if (!(e2 instanceof AtlassianError && e2.status === 404)) throw e2;
      throw new AtlassianError(404, `No page or blog post found with id ${id}`, e.guidance);
    }
  }
}

const docOf = (p: any): AdfNode => toDoc(p.body[ADF].value);
const typeOf = (p: any): string => (p._kind === "page" && p.subtype === "live" ? "live_doc" : p._kind);

/** The token a write must carry: it names the state of the content that was read.
 *  A published version is named by its number. A draft always stays at version 1, so it is named by the time of its last save,
 *  which changes on every save (by this tool, by REST or from the editor). */
const tokenOf = (p: any): string => (p.status === "draft" ? `d1:${Date.parse(p.version?.createdAt ?? "") || 0}` : `v:${p.version?.number}`);

const envelope = (p: any) => ({ id: String(p.id), type: typeOf(p), title: p.title, status: p.status, spaceId: p.spaceId,
  ...(p.parentId ? { parentId: p.parentId } : {}), snapshotToken: tokenOf(p) });
const metadata = (c: AtlassianClient, p: any) => ({ url: webUrl(c.site, p), createdAt: p.createdAt, authorId: p.authorId,
  version: { number: p.version?.number, createdAt: p.version?.createdAt, authorId: p.version?.authorId, message: p.version?.message ?? "" } });

/** accountId → display name (best effort: an empty map if the lookup fails). */
async function userNames(c: AtlassianClient, ids: Array<string | undefined>, signal?: AbortSignal): Promise<Record<string, string>> {
  const uniq = [...new Set(ids.filter((x): x is string => !!x))].slice(0, 250);
  if (!uniq.length) return {};
  try {
    const r = await c.request("POST", "/wiki/api/v2/users-bulk", { signal, body: { accountIds: uniq } });
    return Object.fromEntries((r.results ?? []).map((u: any) => [u.accountId, u.displayName ?? u.publicName]));
  } catch { return {}; }
}

async function spaceIdFromKey(c: AtlassianClient, key: string, signal?: AbortSignal): Promise<string> {
  const r = await c.request("GET", "/wiki/api/v2/spaces", { signal, query: { keys: key, limit: 1 } });
  const s = r.results?.[0];
  if (!s) throw new AtlassianError(404, `Space '${key}' not found`, "List the spaces with the operation listConfluenceSpaces (through executeRead).");
  return s.id;
}

const PARENT_COLLECTIONS = ["pages", "folders", "whiteboards", "databases", "embeds"];
/** Space of a parent, which may be a page or any other content of the tree. */
async function spaceIdOfParent(c: AtlassianClient, parentId: string, signal?: AbortSignal): Promise<string> {
  let first: unknown;
  for (const coll of PARENT_COLLECTIONS) {
    try { return (await c.request("GET", `/wiki/api/v2/${coll}/${enc(parentId)}`, { signal })).spaceId; }
    catch (e) { first ??= e; if (!(e instanceof AtlassianError && e.status === 404)) throw e; }
  }
  throw first;
}

// ---------- validation by Confluence ----------

/** Asks Confluence to convert the document (nothing is saved). An answer other than a conversion is the reason it would be refused. */
async function validateAdf(c: AtlassianClient, doc: AdfNode, signal?: AbortSignal, contextId?: string): Promise<string | undefined> {
  let asyncId: string;
  try {
    ({ asyncId } = await c.request("POST", "/wiki/rest/api/contentbody/convert/async/storage", { signal,
      query: { contentIdContext: contextId }, body: { value: JSON.stringify(doc), representation: ADF } }));
  } catch (e) { if (e instanceof AtlassianError && e.status === 400) return e.message; throw e; }
  for (let k = 0, wait = 300; k < 40; k++, wait = Math.min(wait * 1.5, 2000)) {
    await new Promise((r) => setTimeout(r, wait));
    const r = await c.request("GET", `/wiki/rest/api/contentbody/convert/async/${enc(asyncId)}`, { signal });
    if (r.status === "COMPLETED") return undefined;
    if (r.status === "FAILED") return String(r.error ?? "Confluence could not convert the content");
  }
  throw new AtlassianError(504, "Confluence did not finish checking the content in time", "Retry; nothing was saved.");
}

const refuse = (reason: string, guidance: string, extra: Record<string, unknown> = {}) => ({ ok: false, reason, guidance, ...extra });
/** Errors about what the caller wrote become a result the agent can act on; everything else is thrown. */
function asRefusal(e: unknown) {
  if (e instanceof EditError) return refuse(e.reason, e.message + (e.reason === "granular_edit_unresolved"
    ? " No edit was saved. Read the content again (detail=full) and rebuild the whole edit list from the ids it returns." : " Nothing was saved."));
  if (e instanceof BodyError) return refuse("validation_failed", e.message + " Nothing was saved.");
  throw e;
}

// ---------- getConfluenceContent ----------

const OTHER_COLLECTIONS: Record<string, string> = { folder: "folders", whiteboard: "whiteboards", database: "databases", embed: "embeds" };

/** Content that is not a page or blog post: a comment is read with its body, the other types by their envelope. */
async function readOther(c: AtlassianClient, id: string, format: BodyFormat, notFound: unknown, signal?: AbortSignal): Promise<unknown> {
  let v1: any;
  try { v1 = await c.request("GET", `/wiki/rest/api/content/${enc(id)}`, { signal, query: { status: "any" } }); }
  catch (e) { if (e instanceof AtlassianError && e.status === 404) throw notFound; throw e; }
  if (v1.type === "comment") return { ...(await readComment(c, id, format, undefined, signal)), detail: "full" };
  const coll = OTHER_COLLECTIONS[v1.type];
  const p = coll ? await c.request("GET", `/wiki/api/v2/${coll}/${enc(id)}`, { signal }).catch(() => undefined) : undefined;
  return { id: String(v1.id), type: v1.type, title: p?.title ?? v1.title, status: p?.status ?? v1.status, spaceId: p?.spaceId, parentId: p?.parentId,
    ...(p?.embedUrl ? { body: { format: "url", value: p.embedUrl } } : {}),
    metadata: { url: webUrl(c.site, p ?? v1) },
    note: `This is a ${v1.type}: this tool reads it by title and place only, not its content.` };
}

const getConfluenceContent: ToolDef = {
  name: "getConfluenceContent", displayName: "Confluence: Get content", toolReferenceName: "getConfluenceContent", readOnly: true,
  modelDescription: "Read Confluence content by id or URL: a page, live doc or blog post (also a comment by its id; folders, whiteboards, databases and embeds by title and place only). " +
    "detail: summary = title + excerpt + counts (default, cheap; the excerpt is only the first part of the text, so it is not enough to answer questions about the page); " +
    "outline = every heading with its level and data-local-id; full = the whole body (use it to answer questions about the content and before any edit). " +
    "content_format: html (default) keeps everything: every node has a data-local-id that updateConfluenceContent edits can name, and dates, statuses, mentions, emoji, task and decision state, " +
    "panels, layouts and macros are all there. markdown is for plain reading only: the result lists in lostFeatures what markdown could not carry. " +
    "The result has snapshotToken: pass it to updateConfluenceContent. draft=true reads the unpublished draft of a page or blog post instead of the published version. " +
    "Confluence HTML is not standard HTML: read the format guide once (executeRead name=getContentFormatGuide inputs={toolName:\"updateConfluencePage\"}) before writing any.",
  inputSchema: obj({
    content_id: S("Numeric content id, or a tiny link key (the part after /wiki/x/). One of content_id or content_url is required."),
    content_url: S("Full URL of the content (…/pages/{id}/…, …/blog/…/{id}, /wiki/x/{key}, …/folder/{id}). Prefer this for URLs copied from Confluence."),
    detail: S("summary (default), outline or full", { enum: ["summary", "outline", "full"] }),
    content_format: S("html (default) or markdown", { enum: ["html", "markdown"] }),
    draft: B("Read the draft instead of the published version (pages and blog posts)"),
  }),
  describe: (i) => `Read Confluence content ${i.content_id ?? i.content_url}${i.draft ? " (draft)" : ""} (${i.detail ?? "summary"})`,
  async run(c, i, signal) {
    const id = idOf(i, c.site);
    const detail = i.detail ?? "summary";
    if (!["summary", "outline", "full"].includes(detail)) throw bad("detail must be summary, outline or full.");
    const format = formatOf(i.content_format);
    let p: any, noDraft = false;
    try { p = await getDocContent(c, id, { body: true, draft: !!i.draft }, signal); }
    catch (e) {
      if (!(e instanceof AtlassianError && e.status === 404)) throw e;
      if (!i.draft) return readOther(c, id, format, e, signal);
      // Confluence keeps a draft of published content only once someone has started one.
      p = await getDocContent(c, id, { body: true }, signal);
      noDraft = true;
    }
    const doc = docOf(p);
    const gone = p.status !== "current" && p.status !== "draft";
    const head = { ...envelope(p), detail };
    const tail = { metadata: metadata(c, p),
      ...(gone ? { note: `This ${p._kind} is ${p.status === "trashed" ? "in the trash (deleted)" : String(p.status)}: it is not current content and cannot be edited here. Say so to the user before using what it says.` } : {}),
      ...(noDraft ? { note: "There is no draft of this content: this is the published version. An update with draft=true and this snapshotToken starts a draft." } : {}),
      ...(p.status === "draft" ? { note: i.draft && (await isPublished(c, p, signal))
        ? "This is the draft of published content: what was typed in the Confluence editor and not published yet is in it, and edits published after the draft was started may be missing. " +
          "An update with this snapshotToken and draft=true saves the draft; publishing it is done by the user in Confluence."
        : "This is an unpublished draft: nothing of it is published yet." } : {}) };
    if (detail === "summary") return { ...head, summary: summary(doc), ...tail };
    if (detail === "outline") { ensureIds(doc); return { ...head, outline: outline(doc), ...tail }; }
    return { ...head, body: renderBody(doc, format, true).body, ...tail };
  },
};

/** Whether a draft that was read belongs to a page that has a published version. */
async function isPublished(c: AtlassianClient, p: any, signal?: AbortSignal): Promise<boolean> {
  try { return (await c.request("GET", `/wiki/api/v2/${p._coll}/${enc(p.id)}`, { signal })).status === "current"; } catch { return false; }
}

// ---------- updateConfluenceContent ----------

const EDIT_NAMES = "replaceNode, insertNodeAfter, insertNodeBefore, deleteNode, removeNodes, moveNode, appendNodeToEnd, setAttrs";

const updateConfluenceContent: ToolDef = {
  name: "updateConfluenceContent", displayName: "Confluence: Update content", toolReferenceName: "updateConfluenceContent", readOnly: false,
  modelDescription: "Update a Confluence page, live doc or blog post: edit named nodes, replace the whole body, and/or change the title. " +
    "First read it with getConfluenceContent (detail=full, content_format=html) and pass the snapshotToken of that read; if the content changed since, the update answers " +
    "snapshot_stale and you must read again and rebuild the change (do not resend the same input with the new token). Every successful update returns the next token. " +
    `PREFER edits: an array of { name, localId, value, arguments } applied in order, where name is one of ${EDIT_NAMES}, localId is the data-local-id of a node from your read ` +
    "and value is HTML in the format of the guide. replaceNode / insertNodeBefore / insertNodeAfter take value (one or more nodes of the kind that fits that place: blocks for a block, " +
    "<li> for a list item, <tr> for a row, text for the inside of a paragraph is NOT a node: replace the paragraph itself); deleteNode takes only localId; " +
    "removeNodes takes arguments.localIds; appendNodeToEnd takes value (and optionally localId of a container, otherwise the end of the page); " +
    "moveNode takes arguments { targetLocalId, position: \"after\" | \"before\" }; setAttrs takes arguments.attrs (ADF attribute names, null removes one). " +
    "Only the named nodes change; everything else on the page is saved back exactly as it was. If any edit cannot be applied, nothing is saved. " +
    "body { format: \"html\" | \"markdown\", value } replaces the WHOLE body instead (mutually exclusive with edits): HTML you read and changed keeps what you kept; " +
    "markdown is refused when the page holds content markdown cannot carry. title alone renames. dryRun=true checks the change with Confluence and returns the resulting HTML without saving. " +
    "draft=true saves to the draft instead of publishing (pages and blog posts; it needs the token of a draft=true read). " +
    "Content that was never published (created as a draft) stays a draft when it is updated; draft=false publishes it. " +
    "The draft of content that is already published can be saved (draft=true) but not published from here: the user publishes it in Confluence. " +
    "Confluence HTML is not standard HTML: read the format guide once before writing (executeRead name=getContentFormatGuide inputs={toolName:\"updateConfluencePage\"}).",
  inputSchema: obj({
    contentId: S("Numeric content id. One of contentId or contentUrl is required."),
    contentUrl: S("Full URL of the content. One of contentId or contentUrl is required."),
    snapshotToken: S("The snapshotToken of your most recent getConfluenceContent or updateConfluenceContent result for this content. Required."),
    edits: { type: "array", description: `Edits by node id, applied in order. Each: { name (${EDIT_NAMES}), localId, value (HTML), arguments }. Mutually exclusive with body.`,
      items: { type: "object", properties: { name: S("Operation name"), localId: S("data-local-id of the target node"), value: S("HTML for the new node(s)"),
        arguments: O("removeNodes: { localIds: [...] }; moveNode: { targetLocalId, position }; setAttrs: { attrs: {...} }") }, required: ["name"] } },
    body: O("Whole-body replacement: { format: \"html\" | \"markdown\", value }. Prefer HTML. Mutually exclusive with edits.",
      { properties: { format: S("html (default) or markdown", { enum: ["html", "markdown"] }), value: S("The new body") } }),
    title: S("New title (1-255 characters). Omit to keep the title."),
    draft: B("Save to the draft instead of publishing (pages and blog posts)"),
    dryRun: B("Check the change with Confluence and return the resulting HTML; nothing is saved"),
    versionMessage: S("Version comment"),
    minorEdit: B("Mark the new version as a minor edit (watchers are not notified)"),
  }, ["snapshotToken"]),
  describe: (i) => `${i.dryRun ? "Preview update of" : i.draft ? "Save DRAFT of" : "UPDATE"} Confluence content ${i.contentId ?? i.contentUrl}` +
    (i.title ? ` → title "${i.title}"` : "") +
    (Array.isArray(i.edits) ? `\n\n${i.edits.length} edit(s): ` + i.edits.slice(0, 12).map((e: any) => `${e?.name}${e?.localId ? ` [${e.localId}]` : ""}`).join(", ") +
      "\n\n" + i.edits.slice(0, 6).map((e: any) => (typeof e?.value === "string" ? "- " + e.value.slice(0, 240) : "")).filter(Boolean).join("\n") : "") +
    (i.body ? `\n\nREPLACES THE WHOLE BODY (${i.body?.format ?? "html"}):\n\n${String(i.body?.value ?? "").slice(0, 600)}` : ""),
  async run(c, i, signal) {
    const id = idOf(i, c.site);
    const token = typeof i.snapshotToken === "string" ? i.snapshotToken.trim() : "";
    const title = typeof i.title === "string" && i.title.trim() ? i.title.trim() : undefined;
    const hasEdits = i.edits !== undefined && i.edits !== null, hasBody = i.body !== undefined && i.body !== null;
    if (hasEdits && hasBody) return refuse("validation_failed", "Give edits or body, not both. Nothing was saved.");
    if (!hasEdits && !hasBody && !title) return refuse("validation_failed", "Give edits, body or title. Nothing was saved.");
    if (!/^(v:\d+|d1:\d+)$/.test(token))
      return refuse("validation_failed", "snapshotToken is required: the snapshotToken returned by your last getConfluenceContent of this content (detail=full). Nothing was saved.");
    const fromDraft = token.startsWith("d1:");
    // A draft can hold text someone typed and has not published: a draft save built on the published version would erase it.
    // So a published token may start a draft only where Confluence has none yet.
    if (i.draft && !fromDraft) {
      const existing = await getDocContent(c, id, { draft: true }, signal).catch((e) => { if (e instanceof AtlassianError && e.status === 404) return undefined; throw e; });
      if (existing?.status === "draft")
        return refuse("validation_failed", "This content has a draft. To save to it, read the draft first (getConfluenceContent draft=true, detail=full) and use that content and its snapshotToken: " +
          "the draft can hold text someone typed and has not published, and a save built on the published version would erase it. Nothing was saved.");
    }

    // The state the token names is read again and compared before anything is resolved against it.
    const published = await getDocContent(c, id, { body: !fromDraft }, signal).catch((e) => { if (fromDraft && e instanceof AtlassianError && e.status === 404) return undefined; throw e; });
    const base = fromDraft ? (published?.status === "draft" ? await getDocContent(c, id, { body: true }, signal) : await getDocContent(c, id, { body: true, draft: true }, signal)) : published;
    const status = published?.status ?? base.status;
    if (status !== "current" && status !== "draft")
      return refuse("not_editable", `This ${base._kind} is ${status === "trashed" ? "in the trash" : String(status)}, so nothing was changed. ` +
        "Tell the user: restoring it is done by the user in Confluence, and only then can it be edited.", { status });
    // The draft of published content is not kept in step with it: an edit published after the draft was started is not in the draft,
    // so publishing the draft from here would quietly take that edit back. The Confluence editor is where such a draft is published.
    if (fromDraft && status === "current" && !i.draft)
      return refuse("draft_publish_not_supported", "This snapshotToken is of the draft of content that is already published. Publishing that draft is left to the user in the Confluence editor: " +
        "the draft may not hold edits that were published after it was started, and publishing it from here would take them back without notice. Nothing was saved. " +
        "To save into the draft, pass draft=true. To change the published content, read it without draft and use that snapshotToken.");
    if (tokenOf(base) !== token)
      return refuse("snapshot_stale", "The content changed since the read this token came from, so nothing was saved. Read it again with getConfluenceContent (detail=full) and rebuild the change " +
        "on that content. Do not resend the same input with the current token: node ids and text may have changed.", { currentSnapshot: { token: tokenOf(base) } });

    const before = docOf(base);
    let doc: AdfNode;
    try {
      if (hasEdits) { doc = structuredClone(before); applyEdits(doc, i.edits); }
      else if (hasBody) {
        const b = parseBody(i.body);
        if (!b.doc.content?.length) return refuse("validation_failed", "body is empty: saving it would erase the whole content. Nothing was saved. To change only the title, leave body out.");
        const lost = b.format === "markdown" ? lostInMarkdown(before) : [];
        if (lost.length) return refuse("markdown_would_lose_content", "Replacing the body with markdown would remove content that markdown cannot carry. Nothing was saved. " +
          "Use edits on the nodes you want to change, or read the content as HTML and send the body as HTML.", { lostFeatures: lost });
        doc = b.doc;
        ensureIds(doc, b.virtualIds);
      } else { doc = before; ensureIds(doc); }
    } catch (e) { return asRefusal(e); }
    doc.version ??= 1;

    if (i.dryRun) {
      const invalid = await validateAdf(c, doc, signal, id);
      if (invalid) return refuse("validation_failed", `Confluence does not accept the result: ${invalid}. Nothing was saved.`);
      const ids = ensureIds(doc);
      return { ok: true, reason: "dry_run_validated", body: { format: "html", value: adfToHtml(doc, { ids: ids.virtual, verify: true }).html } };
    }

    // Where the change goes. A draft always stays at version 1. Content that was never published stays a draft unless the caller
    // asks to publish it (draft=false).
    const neverPublished = status === "draft";
    const toDraft = neverPublished ? i.draft !== false : !!i.draft;
    const number = toDraft || neverPublished ? 1 : (published!.version?.number ?? 0) + 1;
    let p: any;
    try {
      p = await c.request("PUT", `/wiki/api/v2/${base._coll}/${enc(id)}`, { signal, body: {
        id, status: toDraft ? "draft" : "current", title: title ?? base.title, body: { representation: ADF, value: JSON.stringify(doc) },
        version: { number, message: i.versionMessage, minorEdit: !!i.minorEdit } } });
    } catch (e) {
      if (e instanceof AtlassianError && e.status === 400) return refuse("validation_failed", `Confluence refused the content: ${e.message}. Nothing was saved.`);
      if (e instanceof AtlassianError && e.status === 409) return refuse("snapshot_stale", "The content was changed by someone else while this update ran, so nothing was saved. Read it again and rebuild the change.");
      throw e;
    }
    // The answer must be the content that was saved, at the version that was sent.
    if (!p || typeof p !== "object" || String(p.id) !== String(id) || (!toDraft && p.version?.number !== number))
      throw new AtlassianError(502, "Confluence answered the save with something other than the saved content",
        "It is not known whether the change was saved. Read the content again with getConfluenceContent and check it before retrying.");
    p = { ...p, _kind: base._kind, _coll: base._coll };
    return { ok: true, content: { id: String(p.id), type: typeOf(p), status: p.status, title: p.title, spaceId: p.spaceId, parentId: p.parentId,
        webUrl: p._links?.webui, baseUrl: `${c.site}/wiki`, version: { number: p.version?.number, createdAt: p.version?.createdAt } },
      snapshot: { token: tokenOf(p) },
      ...(p.status === "draft" ? { editUrl: p._links?.editui ? `${c.site}/wiki${p._links.editui}` : undefined,
        note: "Saved as a draft: nothing is published. The user reviews it in Confluence (editUrl) and publishes it, or call again without draft to publish." } : {}) };
  },
};

// ---------- createConfluenceContent ----------

const DOC_TYPES = ["page", "live_doc", "blogpost"];

const createConfluenceContent: ToolDef = {
  name: "createConfluenceContent", displayName: "Confluence: Create content", toolReferenceName: "createConfluenceContent", readOnly: false,
  modelDescription: "Create Confluence content: a page, live doc or blog post with a body, or an empty folder, whiteboard or database, or an embed of a URL. " +
    "parent: { spaceId } for the top of a space, { parentContentId } (or { parentContentUrl }) to create under existing content, or both. " +
    "body: { format: \"html\" | \"markdown\", value }. Prefer HTML (panels, layouts, statuses, dates, mentions, macros); use markdown only for plain text. " +
    "Confluence HTML is not standard HTML: read the format guide once before writing (executeRead name=getContentFormatGuide inputs={toolName:\"createConfluencePage\"}). " +
    "A page or blog post is created as an UNPUBLISHED DRAFT unless draft=false: the user reviews it in Confluence and publishes it, so give them the returned editUrl. " +
    "A live doc has no draft step: it is visible as soon as it is created.",
  inputSchema: obj({
    contentType: S("page, live_doc, blogpost, folder, whiteboard, database or embed", { enum: ["page", "live_doc", "blogpost", "folder", "whiteboard", "database", "embed", "smart_link"] }),
    title: S("Title (1-255 characters)"),
    parent: O("Where to create it: { spaceId }, { parentContentId }, { parentContentUrl }, or spaceId together with parentContentId.",
      { properties: { spaceId: S("Numeric space id"), spaceKey: S("Space key (resolved to the space id)"), parentContentId: S("Id of the parent content"), parentContentUrl: S("URL of the parent content") } }),
    body: O("Doc types: { format: \"html\" | \"markdown\", value }. Embed: { format: \"url\", value: \"https://…\" }. Folders, whiteboards and databases are created empty.",
      { properties: { format: S("html (default), markdown, or url for an embed"), value: S("The content") } }),
    draft: B("Pages and blog posts: true (default) creates an unpublished draft; false publishes at once"),
    private: B("Only the creator can view and edit it"),
  }, ["contentType", "title", "parent"]),
  describe: (i) => `Create ${DOC_TYPES.includes(i.contentType) && i.contentType !== "live_doc" && i.draft !== false ? "DRAFT " : ""}${i.contentType} "${i.title}" in ` +
    `${i.parent?.parentContentId ?? i.parent?.parentContentUrl ?? i.parent?.spaceId ?? i.parent?.spaceKey}` +
    (DOC_TYPES.includes(i.contentType) && (i.contentType === "live_doc" || i.draft === false) ? " (PUBLISHED at once)" : "") +
    (i.body?.value ? `\n\n${String(i.body.value).slice(0, 600)}` : ""),
  async run(c, i, signal) {
    const type = i.contentType === "smart_link" ? "embed" : String(i.contentType ?? "");
    const title = String(i.title ?? "").trim();
    if (!title) throw bad("title is required.");
    const parent = i.parent && typeof i.parent === "object" ? i.parent : {};
    const parentId = parent.parentContentId || parent.parentContentUrl ? contentIdFrom(parent.parentContentId ?? parent.parentContentUrl, c.site) : undefined;
    const spaceId = parent.spaceId ? String(parent.spaceId) : parent.spaceKey ? await spaceIdFromKey(c, String(parent.spaceKey), signal)
      : parentId ? await spaceIdOfParent(c, parentId, signal) : undefined;
    if (!spaceId) throw bad("parent needs spaceId or parentContentId.", "Find the space with the operation listConfluenceSpaces (through executeRead).");
    const query: Query = i.private ? { private: true } : {};

    if (DOC_TYPES.includes(type)) {
      let doc: AdfNode;
      try { doc = i.body === undefined || i.body === null ? emptyDoc() : parseBody(i.body).doc; } catch (e) { return asRefusal(e); }
      ensureIds(doc);
      const asDraft = type !== "live_doc" && i.draft !== false;
      if (type === "live_doc" && i.draft === true) return refuse("validation_failed", "A live doc has no draft: it is visible as soon as it is created. Create a page to get a draft. Nothing was created.");
      let p: any;
      try {
        p = await c.request("POST", `/wiki/api/v2/${type === "blogpost" ? "blogposts" : "pages"}`, { signal, query, body: {
          spaceId, ...(type !== "blogpost" && parentId ? { parentId } : {}), title, status: asDraft ? "draft" : "current",
          ...(type === "live_doc" ? { subtype: "live" } : {}), body: { representation: ADF, value: JSON.stringify(doc) } } });
      } catch (e) {
        if (e instanceof AtlassianError && e.status === 400) return refuse("validation_failed", `Confluence refused the content: ${e.message}. Nothing was created.`);
        throw e;
      }
      if (!p || typeof p !== "object" || p.id === undefined || p.id === null)
        throw new AtlassianError(502, "Confluence answered the create with something other than the new content",
          "It is not known whether it was created. Tell the user to check Confluence (their drafts too) before retrying.");
      p = { ...p, _kind: type === "blogpost" ? "blogpost" : "page" };
      return { ok: true, content: { id: String(p.id), type: typeOf(p), status: p.status, title: p.title, spaceId: p.spaceId, parentId: p.parentId,
          webUrl: p._links?.webui, baseUrl: `${c.site}/wiki`, version: { number: p.version?.number, createdAt: p.version?.createdAt } },
        snapshot: { token: tokenOf(p) },
        ...(p.status === "draft" ? { editUrl: p._links?.editui ? `${c.site}/wiki${p._links.editui}` : undefined,
          note: "Created as an unpublished draft: nothing is published yet. Give the user the editUrl to review and publish it in Confluence " +
            "(or publish it with updateConfluenceContent, draft=false, and this snapshot token)." } : {}) };
    }

    const coll = ({ folder: "folders", whiteboard: "whiteboards", database: "databases", embed: "embeds" } as Record<string, string>)[type];
    if (!coll) throw bad("contentType must be page, live_doc, blogpost, folder, whiteboard, database or embed.");
    const url = type === "embed" ? String(i.body?.value ?? "").trim() : undefined;
    if (type === "embed" && !/^https?:\/\//i.test(url ?? "")) throw bad('An embed needs body { "format": "url", "value": "https://…" }.');
    if (type !== "embed" && i.body?.value) return refuse("validation_failed", `A ${type} is created empty by this tool: leave body out. Nothing was created.`);
    const r = await c.request("POST", `/wiki/api/v2/${coll}`, { signal, query, body: { spaceId, ...(parentId ? { parentId } : {}), title, ...(url ? { embedUrl: url } : {}) } });
    return { ok: true, content: { id: String(r.id), type: r.type ?? type, status: r.status, title: r.title, spaceId: r.spaceId, parentId: r.parentId,
      webUrl: r._links?.webui, baseUrl: `${c.site}/wiki` } };
  },
};

// ---------- searchConfluence ----------

const decodeEntities = (s: string) => s
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

const searchConfluence: ToolDef = {
  name: "searchConfluence", displayName: "Confluence: Search (CQL)", toolReferenceName: "searchConfluence", readOnly: true,
  modelDescription: "Search Confluence content with CQL. Examples: type = page AND space = \"DEV\"; title ~ \"onboarding\" AND lastmodified > \"2025-01-01\"; " +
    "text ~ \"release notes\" AND type IN (page, blogpost) ORDER BY lastmodified DESC; creator = currentUser(). " +
    "Returns id, type, title, space, url, last modified and an excerpt per result; read one with getConfluenceContent. Page with cursor.",
  inputSchema: obj({
    cql: S("CQL query (max 4096 characters)"),
    cqlcontext: S("JSON-encoded execution context, e.g. {\"spaceKey\":\"DEV\"}; restricts the search to that scope"),
    limit: N("Results per page (1-100, default 25)"),
    cursor: S("Cursor returned by a previous call"),
    expand: S("Comma-separated content properties to expand on each result (e.g. space, version). Use sparingly."),
  }, ["cql"]),
  describe: (i) => `Search Confluence: ${i.cql}`,
  async run(c, i, signal) {
    if (typeof i.cql !== "string" || !i.cql.trim()) throw bad("cql is required.", 'For a text search use: text ~ "your words" AND type IN (page, blogpost).');
    const r = await c.request("GET", "/wiki/rest/api/search", { signal, query: {
      cql: i.cql, cqlcontext: i.cqlcontext, limit: clamp(i.limit, 1, 100, 25), cursor: i.cursor, expand: i.expand } });
    const next = cursorOf(r);
    return {
      results: (r.results ?? []).map((x: any) => ({ id: x.content?.id ?? x.space?.id, type: x.content?.type ?? x.entityType, title: x.content?.title ?? x.title,
        space: x.resultGlobalContainer?.title, url: x.url ? `${c.site}/wiki${x.url}` : undefined, lastModified: x.lastModified,
        excerpt: decodeEntities(String(x.excerpt ?? "").replace(/@@@(end)?hl@@@/g, "")).replace(/\s+/g, " ").trim(),
        ...(i.expand && x.content ? { content: x.content } : {}) })),
      totalSize: r.totalSize, ...(next ? { nextCursor: next } : {}),
    };
  },
};

export const CONFLUENCE_TOOLS: ToolDef[] = [getConfluenceContent, createConfluenceContent, updateConfluenceContent, searchConfluence];

// ---------- comments ----------

const commentKind = (v: unknown): "footer" | "inline" | undefined => (v === "footer" || v === "inline" ? v : undefined);

async function fetchComment(c: AtlassianClient, id: string, kind: "footer" | "inline" | undefined, signal?: AbortSignal): Promise<any> {
  let first: unknown;
  for (const k of kind ? [kind] : (["footer", "inline"] as const)) {
    try { return { ...(await c.request("GET", `/wiki/api/v2/${k}-comments/${enc(id)}`, { signal, query: { "body-format": ADF } })), _kind: k }; }
    catch (e) { first ??= e; if (!(e instanceof AtlassianError && e.status === 404)) throw e; }
  }
  throw first;
}

const slimComment = (c: AtlassianClient, x: any, format: BodyFormat, names: Record<string, string>) => ({
  id: String(x.id), type: x._kind, ...(x.parentCommentId ? { parentCommentId: x.parentCommentId } : {}),
  author: { accountId: x.version?.authorId, displayName: names[x.version?.authorId] }, createdAt: x.version?.createdAt, version: x.version?.number,
  ...(x._kind === "inline" ? { highlighted: x.properties?.inlineOriginalSelection ?? x.properties?.["inline-original-selection"], resolutionStatus: x.resolutionStatus } : {}),
  ...(x._links?.webui ? { url: `${c.site}/wiki${x._links.webui}` } : {}),
  body: renderBody(toDoc(x.body?.[ADF]?.value), format).body });

async function readComment(c: AtlassianClient, id: string, format: BodyFormat, kind: "footer" | "inline" | undefined, signal?: AbortSignal) {
  const x = await fetchComment(c, id, kind, signal);
  const names = await userNames(c, [x.version?.authorId], signal);
  return { ...slimComment(c, x, format, names), contentId: x.pageId ?? x.blogPostId };
}

async function repliesOf(c: AtlassianClient, top: any[], signal?: AbortSignal) {
  // A reply to a footer comment can itself have replies, so each level is followed; every page of a long thread is read.
  const replies: Record<string, any[]> = {};
  const MAX = 500, MAX_DEPTH = 10;
  let fetched = 0, truncated = false, level = top;
  for (let depth = 1; level.length; depth++) {
    if (depth > MAX_DEPTH || fetched >= MAX) { truncated = true; break; }
    const next: any[] = [];
    for (let k = 0; k < level.length; k += 5) {
      await Promise.all(level.slice(k, k + 5).map(async (x) => {
        const list: any[] = [];
        let cursor: string | undefined;
        do {
          const r = await c.request("GET", `/wiki/api/v2/${x._kind}-comments/${enc(x.id)}/children`, { signal, query: { "body-format": ADF, limit: 100, sort: "created-date", cursor } });
          list.push(...(r.results ?? []).map((y: any) => ({ ...y, _kind: x._kind })));
          cursor = cursorOf(r);
        } while (cursor && list.length < MAX);
        if (cursor) truncated = true;
        replies[x.id] = list;
        fetched += list.length;
        if (x._kind === "footer") next.push(...list); // replies to an inline comment are a flat list
      }));
    }
    level = next;
  }
  return { replies, truncated };
}

/** How often the selected text occurs in the text of the page, counted paragraph by paragraph (an inline comment sits inside one). */
function countSelection(doc: AdfNode, selection: string): number {
  let n = 0;
  const walk = (x: AdfNode) => {
    if (x.type === "codeBlock") return;
    if (["paragraph", "heading", "taskItem", "decisionItem"].includes(x.type)) {
      const text = nodeText(x);
      for (let at = text.indexOf(selection); at >= 0; at = text.indexOf(selection, at + selection.length)) n++;
    } else (x.content ?? []).forEach(walk);
  };
  walk(doc);
  return n;
}

const BODY_INPUT = inp("body", "object", 'The comment: { "format": "html" | "markdown", "value": "…" }. HTML (default) is the format of the guide (getContentFormatGuide); it can hold mentions, dates, statuses, tasks.', true);
const BODY_FORMAT_INPUT = inp("body-format", "string", "html (default) keeps everything; markdown is for plain reading and lists what it lost in lostFeatures", false, ["html", "markdown"]);

const COMMENT_OPS: Operation[] = [
  {
    name: "listConfluenceComments", product: "confluence", tier: "read",
    description: "List the comments on a Confluence page or blog post: footer comments (below the content) and inline comments (anchored to highlighted text, returned in highlighted, with resolutionStatus), each with its replies.",
    inputs: [inp("content-id", "string", "Id or URL of the page or blog post", true), inp("comment-type", "string", "footer, inline or all (default)", false, ["all", "footer", "inline"]),
      BODY_FORMAT_INPUT, inp("include-replies", "boolean", "Read the replies of each comment (default true)"),
      inp("resolution-status", "string", "Inline comments: only those with this status (open, resolved, …). Default: all"),
      inp("limit", "number", "Top-level comments per type (1-100, default 25)"), inp("cursor", "string", "nextCursor of a previous call; needs comment-type footer or inline"),
      inp("sort", "string", "created-date (default), -created-date, modified-date, -modified-date")],
    async run(c, i, signal) {
      const type = pick(i, "comment-type", "commentType") ?? "all";
      const kinds: Array<"footer" | "inline"> = type === "all" ? ["footer", "inline"] : commentKind(type) ? [type] : [];
      if (!kinds.length) throw bad("comment-type must be footer, inline or all.");
      if (i.cursor && kinds.length > 1) throw bad("cursor needs comment-type footer or inline.", "Repeat the call with the type whose nextCursor you are following.");
      const format = formatOf(pick(i, "body-format", "bodyFormat", "content_format"));
      const p = await getDocContent(c, contentIdFrom(pick(i, "content-id", "contentId", "content_id"), c.site), {}, signal);
      const lists = await Promise.all(kinds.map((k) => c.request("GET", `/wiki/api/v2/${p._coll}/${enc(p.id)}/${k}-comments`, { signal,
        query: { "body-format": ADF, limit: clamp(i.limit, 1, 100, 25), cursor: i.cursor, sort: i.sort ?? "created-date",
          ...(k === "inline" ? { "resolution-status": pick(i, "resolution-status", "resolutionStatus") } : {}) } })));
      const top: any[] = lists.flatMap((r, n) => (r.results ?? []).map((x: any) => ({ ...x, _kind: kinds[n] })));
      const { replies, truncated } = pick(i, "include-replies", "includeReplies") === false ? { replies: {} as Record<string, any[]>, truncated: false } : await repliesOf(c, top, signal);
      const names = await userNames(c, [...top, ...Object.values(replies).flat()].map((x) => x.version?.authorId), signal);
      const slim = (x: any): any => ({ ...slimComment(c, x, format, names), ...(replies[x.id]?.length ? { replies: replies[x.id].map(slim) } : {}) });
      return { content: { id: String(p.id), type: typeOf(p), title: p.title }, comments: top.map(slim),
        ...(truncated ? { repliesTruncated: "Some replies were not read (a very long or very deep thread). Say so to the user instead of treating the thread as complete." } : {}),
        ...Object.fromEntries(kinds.map((k, n) => [k === "footer" ? "nextFooterCursor" : "nextInlineCursor", cursorOf(lists[n])]).filter(([, v]) => v)) };
    },
  },
  {
    name: "getConfluenceComment", product: "confluence", tier: "read", description: "Get one Confluence comment by id, optionally with its replies.",
    inputs: [inp("commentId", "string", "Comment id", true), inp("comment-type", "string", "footer or inline (default: found by id)", false, ["footer", "inline"]), BODY_FORMAT_INPUT,
      inp("include-replies", "boolean", "Also return the replies (default false)")],
    async run(c, i, signal) {
      const format = formatOf(pick(i, "body-format", "bodyFormat"));
      const x = await fetchComment(c, String(i.commentId ?? ""), commentKind(pick(i, "comment-type", "commentType")), signal);
      const { replies } = pick(i, "include-replies", "includeReplies") === true ? await repliesOf(c, [x], signal) : { replies: {} as Record<string, any[]> };
      const names = await userNames(c, [x, ...Object.values(replies).flat()].map((y) => y.version?.authorId), signal);
      const slim = (y: any): any => ({ ...slimComment(c, y, format, names), ...(replies[y.id]?.length ? { replies: replies[y.id].map(slim) } : {}) });
      return { ...slim(x), contentId: x.pageId ?? x.blogPostId };
    },
  },
  {
    name: "createConfluenceComment", product: "confluence", tier: "write",
    description: "Comment on a Confluence page or blog post. Three modes: a footer comment (contentId); a reply to a footer or inline comment (parentCommentId); " +
      "an inline comment anchored to text of the page (contentId, commentType inline, inlineSelection { text, matchIndex }: text is plain text exactly as shown on the page, inside one paragraph and not in a code block; matchIndex picks which occurrence, 0 = first).",
    inputs: [inp("contentId", "string", "Id or URL of the page or blog post (not needed for a reply)"), inp("commentType", "string", "footer (default) or inline", false, ["footer", "inline"]),
      BODY_INPUT, inp("parentCommentId", "string", "Reply to this comment"),
      inp("inlineSelection", "object", "Inline comment: { text, matchIndex (0-based, default 0), matchCount (optional: how often the text occurs on the page; counted for you when left out) }")],
    describe: (i) => (i.parentCommentId ? `Reply to Confluence comment ${i.parentCommentId}` : `${i.commentType === "inline" ? "Inline comment" : "Comment"} on Confluence content ${i.contentId}` +
      (i.inlineSelection?.text ? ` at "${String(i.inlineSelection.text).slice(0, 80)}"` : "")) + `:\n\n${String(i.body?.value ?? i.body ?? "").slice(0, 500)}`,
    async run(c, i, signal) {
      let doc: AdfNode;
      try { doc = parseBody(i.body).doc; } catch (e) { return asRefusal(e); }
      const body = { representation: ADF, value: JSON.stringify(doc) };
      if (i.parentCommentId) { // the footer endpoint accepts replies to footer and inline comments alike
        const r = await c.request("POST", "/wiki/api/v2/footer-comments", { signal, body: { parentCommentId: String(i.parentCommentId), body } });
        return { ok: true, commentId: String(r.id), replyTo: r.parentCommentId ?? i.parentCommentId, contentId: r.pageId ?? r.blogPostId };
      }
      if (!i.contentId) throw bad("Give contentId (or parentCommentId for a reply).");
      const sel = i.inlineSelection && typeof i.inlineSelection === "object" ? i.inlineSelection : undefined;
      const inline = i.commentType === "inline" || !!sel;
      const target = await getDocContent(c, contentIdFrom(i.contentId, c.site), { body: inline }, signal);
      const on = { [target._kind === "blogpost" ? "blogPostId" : "pageId"]: target.id };
      if (!inline) {
        const r = await c.request("POST", "/wiki/api/v2/footer-comments", { signal, body: { ...on, body } });
        return { ok: true, commentId: String(r.id), type: "footer", contentId: String(target.id) };
      }
      const text = typeof sel?.text === "string" ? sel.text : "";
      if (!text) throw bad("An inline comment needs inlineSelection.text: the text on the page to anchor it to.");
      const matches = Number.isInteger(sel.matchCount) ? sel.matchCount : countSelection(docOf(target), text);
      const index = Math.max(0, Math.floor(Number(sel.matchIndex ?? 0)) || 0);
      if (!matches || index >= matches) return refuse(matches ? "occurrence_out_of_range" : "text_not_found",
        "inlineSelection.text must be plain text exactly as it appears on the page (no HTML, no markdown), inside one paragraph. Read the content and copy a short phrase. Nothing was created.", { matches });
      try {
        const r = await c.request("POST", "/wiki/api/v2/inline-comments", { signal, body: { ...on, body,
          inlineCommentProperties: { textSelection: text, textSelectionMatchCount: matches, textSelectionMatchIndex: index } } });
        return { ok: true, commentId: String(r.id), type: "inline", contentId: String(target.id), highlighted: text, matchIndex: index, matches };
      } catch (e) {
        if (e instanceof AtlassianError && e.status === 400) return refuse("anchor_failed", `Confluence could not anchor the comment to "${text.slice(0, 60)}" (it was counted ${matches} time(s) on the page): ${e.message}. ` +
          "Use a shorter phrase that sits inside one paragraph; text inside a code block cannot be commented. Nothing was created.", { matches });
        throw e;
      }
    },
  },
  {
    name: "updateConfluenceComment", product: "confluence", tier: "write", description: "Replace the body of an existing Confluence footer or inline comment.",
    inputs: [inp("commentId", "string", "Comment id", true), BODY_INPUT, inp("commentType", "string", "footer or inline (default: found by id)", false, ["footer", "inline"]),
      inp("expectedVersion", "number", "The version of the comment you read; the update is refused if it changed since")],
    describe: (i) => `UPDATE Confluence comment ${i.commentId}:\n\n${String(i.body?.value ?? i.body ?? "").slice(0, 500)}`,
    async run(c, i, signal) {
      let doc: AdfNode;
      try { doc = parseBody(i.body).doc; } catch (e) { return asRefusal(e); }
      const cur = await fetchComment(c, String(i.commentId ?? ""), commentKind(i.commentType), signal);
      if (i.expectedVersion !== undefined && Number(i.expectedVersion) !== cur.version?.number)
        return refuse("version_conflict", "The comment changed since you read it, so nothing was saved. Read it again (getConfluenceComment) and rebuild the change.", { currentVersion: cur.version?.number });
      const r = await c.request("PUT", `/wiki/api/v2/${cur._kind}-comments/${enc(cur.id)}`, { signal, body: {
        version: { number: (cur.version?.number ?? 0) + 1 }, body: { representation: ADF, value: JSON.stringify(doc) } } });
      return { ok: true, commentId: String(r.id), type: cur._kind, version: r.version?.number };
    },
  },
  {
    name: "updateConfluenceCommentResolution", product: "confluence", tier: "write", description: "Resolve or reopen a Confluence inline comment.",
    inputs: [inp("commentId", "string", "Comment id", true), inp("resolved", "boolean", "true = resolve, false = reopen", true)],
    describe: (i) => `${i.resolved ? "Resolve" : "Reopen"} Confluence comment ${i.commentId}`,
    async run(c, i, signal) {
      if (typeof i.resolved !== "boolean") throw bad("resolved must be true or false.");
      const cur = await fetchComment(c, String(i.commentId ?? ""), "inline", signal);
      const r = await c.request("PUT", `/wiki/api/v2/inline-comments/${enc(cur.id)}`, { signal, body: {
        version: { number: (cur.version?.number ?? 0) + 1 }, body: { representation: ADF, value: cur.body?.[ADF]?.value }, resolved: i.resolved } });
      return { ok: true, commentId: String(r.id), resolutionStatus: r.resolutionStatus };
    },
  },
];

// ---------- the content tree, versions, attachments, labels, tasks ----------

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const cqlEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const CONTENT_ID = inp("contentId", "string", "Id or URL of the content", true);

const TREE_OPS: Operation[] = [
  {
    name: "getConfluenceContentAncestors", product: "confluence", tier: "read", description: "The ancestor chain of a Confluence page, from the top of the space down to its parent, with titles.",
    inputs: [CONTENT_ID],
    async run(c, i, signal) {
      const id = idOf(i, c.site);
      const anc = await c.request("GET", `/wiki/api/v2/pages/${enc(id)}/ancestors`, { signal, query: { limit: 250 } });
      const list: Array<{ id: string; type: string; title?: string }> = (anc.results ?? []).map((a: any) => ({ id: a.id, type: a.type }));
      const titles: Record<string, string> = {};
      const pageIds = list.filter((a) => a.type === "page").map((a) => a.id);
      const jobs: Promise<unknown>[] = list.filter((a) => a.type !== "page" && OTHER_COLLECTIONS[a.type]).map((a) =>
        c.request("GET", `/wiki/api/v2/${OTHER_COLLECTIONS[a.type]}/${enc(a.id)}`, { signal }).then((f) => { titles[a.id] = f.title; }).catch(() => undefined));
      if (pageIds.length) jobs.push(c.request("GET", "/wiki/api/v2/pages", { signal, query: { id: pageIds.join(","), limit: 250 } })
        .then((r) => { for (const x of r.results ?? []) titles[x.id] = x.title; }).catch(() => undefined));
      await Promise.all(jobs);
      return { contentId: id, ancestors: list.map((a) => ({ ...a, title: titles[a.id] })) };
    },
  },
  {
    name: "getConfluenceContentDescendants", product: "confluence", tier: "read",
    description: "List what is under a Confluence page or folder: its direct children (depth 1, default) or the whole subtree down to depth (2-10; each item then has depth and parentId). Items can be pages, folders, whiteboards, databases or embeds.",
    inputs: [CONTENT_ID, inp("depth", "number", "1 (default) = direct children; 2-10 = descendants down to that depth"), inp("limit", "number", "Items per call (1-250, default 100)"), inp("cursor", "string", "nextCursor of a previous call")],
    async run(c, i, signal) {
      const id = enc(idOf(i, c.site));
      const depth = clamp(i.depth, 1, 10, 1);
      const sub = depth > 1 ? "descendants" : "direct-children";
      const query = { limit: clamp(i.limit, 1, 250, 100), cursor: i.cursor, ...(depth > 1 ? { depth } : {}) };
      let r, first: unknown;
      for (const coll of PARENT_COLLECTIONS) {
        try { r = await c.request("GET", `/wiki/api/v2/${coll}/${id}/${sub}`, { signal, query }); break; }
        catch (e) { first ??= e; if (!(e instanceof AtlassianError && e.status === 404)) throw e; }
      }
      if (!r) throw first;
      const next = cursorOf(r);
      return { results: (r.results ?? []).map((x: any) => ({ id: x.id, type: x.type, title: x.title, status: x.status, ...(depth > 1 ? { depth: x.depth, parentId: x.parentId } : {}) })),
        ...(next ? { nextCursor: next } : {}) };
    },
  },
  {
    name: "listConfluenceContent", product: "confluence", tier: "read", description: "List the content of one type in one Confluence space (page, blogpost, whiteboard, database, embed, folder). status=draft lists the caller's unpublished page drafts.",
    inputs: [inp("type", "string", "page, blogpost, whiteboard, database, embed or folder", true), inp("spaceId", "string", "Numeric space id (or spaceKey)", false), inp("spaceKey", "string", "Space key"),
      inp("status", "string", "current (default), draft, archived or trashed"), inp("title", "string", "Pages and blog posts: only content with exactly this title"),
      inp("limit", "number", "Items per call (1-250, default 50)"), inp("cursor", "string", "nextCursor of a previous call")],
    async run(c, i, signal) {
      const type = String(i.type ?? "page");
      const status = i.status ?? "current";
      if (status === "draft") { // v2 does not list drafts; v1 does
        if (type !== "page" && type !== "blogpost") throw bad("Only pages and blog posts have drafts.");
        const key = i.spaceKey ?? (i.spaceId ? (await c.request("GET", `/wiki/api/v2/spaces/${enc(i.spaceId)}`, { signal })).key : undefined);
        if (!key) throw bad("Give spaceId or spaceKey.");
        const r = await c.request("GET", "/wiki/rest/api/content", { signal, query: { status: "draft", type, spaceKey: key, title: i.title, limit: clamp(i.limit, 1, 100, 50), start: Number(i.cursor) || 0 } });
        const start = (Number(i.cursor) || 0) + (r.results?.length ?? 0);
        return { results: (r.results ?? []).map((x: any) => ({ id: x.id, type: x.type, title: x.title, status: x.status })), ...(r._links?.next ? { nextCursor: String(start) } : {}) };
      }
      const coll = type === "page" ? "pages" : type === "blogpost" ? "blogposts" : OTHER_COLLECTIONS[type];
      if (!coll) throw bad("type must be page, blogpost, whiteboard, database, embed or folder.");
      const spaceId = i.spaceId ? String(i.spaceId) : i.spaceKey ? await spaceIdFromKey(c, String(i.spaceKey), signal) : undefined;
      if (!spaceId) throw bad("Give spaceId or spaceKey.");
      const doc = type === "page" || type === "blogpost";
      const r = doc
        ? await c.request("GET", `/wiki/api/v2/spaces/${enc(spaceId)}/${coll}`, { signal, query: { status, title: i.title, limit: clamp(i.limit, 1, 250, 50), cursor: i.cursor } })
        : await c.request("GET", "/wiki/rest/api/search", { signal, query: { limit: clamp(i.limit, 1, 100, 50), cursor: i.cursor,
            cql: `type = ${type} AND space = "${cqlEscape(String(i.spaceKey ?? (await c.request("GET", `/wiki/api/v2/spaces/${enc(spaceId)}`, { signal })).key))}"` } });
      const next = cursorOf(r);
      return { results: (r.results ?? []).map((x: any) => (doc ? { id: x.id, type, title: x.title, status: x.status, parentId: x.parentId, url: webUrl(c.site, x) }
        : { id: x.content?.id, type, title: x.content?.title ?? x.title, url: x.url ? `${c.site}/wiki${x.url}` : undefined })), ...(next ? { nextCursor: next } : {}) };
    },
  },
  {
    name: "listConfluenceSpaces", product: "confluence", tier: "read", description: "List the Confluence spaces the caller can see (id, key, name, type). Filter by keys or ids, or by text in the name or key.",
    inputs: [inp("keys", "string", "Comma-separated space keys"), inp("ids", "string", "Comma-separated space ids"), inp("type", "string", "global, personal, …"),
      inp("status", "string", "current (default) or archived"), inp("query", "string", "Case-insensitive text in the name or key"), inp("limit", "number", "Spaces per call (1-250, default 100)"), inp("cursor", "string", "nextCursor of a previous call")],
    async run(c, i, signal) {
      const q = String(i.query ?? "").toLowerCase();
      const out: any[] = [];
      let cursor: string | undefined = i.cursor, r: any;
      do {
        r = await c.request("GET", "/wiki/api/v2/spaces", { signal, query: { limit: q ? 250 : clamp(i.limit, 1, 250, 100), cursor, status: i.status ?? "current", type: i.type,
          keys: i.keys ? String(i.keys).split(",").map((s) => s.trim()) : undefined, ids: i.ids ? String(i.ids).split(",").map((s) => s.trim()) : undefined } });
        out.push(...(r.results ?? []));
        cursor = cursorOf(r);
      } while (q && cursor && out.length < 2000); // a text filter reads every space, since Confluence has none
      return { results: out.filter((s) => !q || s.name.toLowerCase().includes(q) || s.key.toLowerCase().includes(q))
        .map((s) => ({ id: s.id, key: s.key, name: s.name, type: s.type, status: s.status, homepageId: s.homepageId })), ...(cursor && !q ? { nextCursor: cursor } : {}) };
    },
  },
  {
    name: "getConfluenceSpace", product: "confluence", tier: "read", description: "Get one Confluence space by id or key (id, key, name, type, homepageId, description).",
    inputs: [inp("spaceIdOrKey", "string", "Space id (a number) or space key", true)],
    async run(c, i, signal) {
      const v = String(i.spaceIdOrKey ?? "").trim();
      if (!v) throw bad("spaceIdOrKey is required.");
      const r = await c.request("GET", "/wiki/api/v2/spaces", { signal, query: { ...(/^\d+$/.test(v) ? { ids: v } : { keys: v }), limit: 1, "description-format": "plain" } });
      const s = r.results?.[0];
      if (!s) throw new AtlassianError(404, "Space not found", "List the spaces with listConfluenceSpaces.");
      return { id: s.id, key: s.key, name: s.name, type: s.type, status: s.status, homepageId: s.homepageId, description: s.description?.plain?.value, url: s._links?.webui ? `${c.site}/wiki${s._links.webui}` : undefined };
    },
  },
  {
    name: "listConfluenceContentVersions", product: "confluence", tier: "read", description: "List the version history of a Confluence page, live doc or blog post, newest first (number, author, date, message).",
    inputs: [CONTENT_ID, inp("limit", "number", "Versions per call (1-50, default 10)"), inp("cursor", "string", "nextCursor of a previous call")],
    async run(c, i, signal) {
      const p = await getDocContent(c, idOf(i, c.site), {}, signal);
      const r = await c.request("GET", `/wiki/api/v2/${p._coll}/${enc(p.id)}/versions`, { signal, query: { limit: clamp(i.limit, 1, 50, 10), cursor: i.cursor, sort: "-modified-date" } });
      const names = await userNames(c, (r.results ?? []).map((v: any) => v.authorId), signal);
      const next = cursorOf(r);
      return { contentId: String(p.id), type: typeOf(p), title: p.title, currentVersion: p.version?.number,
        versions: (r.results ?? []).map((v: any) => ({ number: v.number, createdAt: v.createdAt, author: { accountId: v.authorId, displayName: names[v.authorId] },
          ...(v.message ? { message: v.message } : {}), ...(v.minorEdit ? { minorEdit: true } : {}) })), ...(next ? { nextCursor: next } : {}) };
    },
  },
  {
    name: "getConfluenceContentVersion", product: "confluence", tier: "read", description: "Read one historical version of a Confluence page, live doc or blog post. With content_format the body of that version is returned (for reading; it is not the base of an edit).",
    inputs: [CONTENT_ID, inp("versionNumber", "number", "Version number (from listConfluenceContentVersions)", true), inp("content_format", "string", "html or markdown: also return the body of that version", false, ["html", "markdown"])],
    async run(c, i, signal) {
      const n = Math.floor(Number(i.versionNumber));
      if (!(n >= 1)) throw bad("versionNumber must be 1 or higher.", "List the versions with listConfluenceContentVersions.");
      const withBody = i.content_format !== undefined && i.content_format !== null && i.content_format !== "";
      const p = await getDocContent(c, idOf(i, c.site), { body: withBody, version: n }, signal);
      return { id: String(p.id), type: typeOf(p), title: p.title, status: p.status, version: { number: p.version?.number, createdAt: p.version?.createdAt, authorId: p.version?.authorId, message: p.version?.message ?? "" },
        ...(withBody ? { body: renderBody(docOf(p), formatOf(i.content_format)).body } : {}) };
    },
  },
  {
    name: "restoreConfluenceContentVersion", product: "confluence", tier: "write",
    description: "Restore an earlier version of a Confluence page, live doc or blog post as a NEW latest version. Nothing is lost: the history stays.",
    inputs: [CONTENT_ID, inp("versionNumber", "number", "Version number to restore", true), inp("message", "string", "Version comment (default: Restored version N)"), inp("restoreTitle", "boolean", "Also restore the title of that version (default false)")],
    describe: (i) => `RESTORE Confluence content ${i.contentId} to version ${i.versionNumber}`,
    async run(c, i, signal) {
      const id = idOf(i, c.site);
      const versionNumber = Math.floor(Number(i.versionNumber));
      if (!(versionNumber >= 1)) throw bad("versionNumber must be 1 or higher.", "List the versions with listConfluenceContentVersions.");
      const r = await c.request("POST", `/wiki/rest/api/content/${enc(id)}/version`, { signal, body: {
        operationKey: "restore", params: { versionNumber, message: i.message ?? `Restored version ${versionNumber}`, restoreTitle: !!i.restoreTitle } } });
      return { ok: true, contentId: id, restoredFrom: versionNumber, version: r.number, snapshot: { token: `v:${r.number}` } };
    },
  },
  {
    name: "moveConfluenceContent", product: "confluence", tier: "write",
    description: "Move a Confluence page (with what is under it) in the content tree. position append makes it the last child of targetId; before / after place it next to targetId. The target may be a folder (append) or in another space. The id does not change.",
    inputs: [inp("id", "string", "Id or URL of the page to move", true), inp("position", "string", "append, before or after", true, ["append", "before", "after"]), inp("targetId", "string", "Id or URL of the target", true)],
    describe: (i) => `MOVE Confluence page ${i.id} ${i.position === "before" || i.position === "after" ? i.position : "under"} ${i.targetId}`,
    async run(c, i, signal) {
      const id = contentIdFrom(i.id, c.site), target = contentIdFrom(i.targetId, c.site);
      if (!["append", "before", "after"].includes(i.position)) throw bad("position must be append, before or after.");
      await c.request("PUT", `/wiki/rest/api/content/${enc(id)}/move/${i.position}/${enc(target)}`, { signal });
      const p = await c.request("GET", `/wiki/api/v2/pages/${enc(id)}`, { signal });
      return { ok: true, id: String(p.id), title: p.title, position: i.position, targetId: target, parentId: p.parentId, spaceId: p.spaceId, url: webUrl(c.site, p) };
    },
  },
  {
    name: "copyConfluenceContent", product: "confluence", tier: "write",
    description: "Copy a Confluence page on the server, with its attachments and labels (the content does not pass through the chat, so it works for very large pages). The copy is published. If the title is taken Confluence adds \" (2)\"; the returned title is the real one.",
    inputs: [CONTENT_ID, inp("title", "string", "Title of the copy", true), inp("parentContentId", "string", "Parent of the copy (default: next to the source)"), inp("destinationSpaceKey", "string", "Copy to the top of this space instead")],
    describe: (i) => `COPY Confluence page ${i.contentId} as "${i.title}" → ${i.parentContentId ? `under ${i.parentContentId}` : i.destinationSpaceKey ? `space ${i.destinationSpaceKey}` : "next to the source"}`,
    async run(c, i, signal) {
      const src = await getDocContent(c, idOf(i, c.site), {}, signal);
      const destination = i.parentContentId ? { type: "parent_page", value: contentIdFrom(i.parentContentId, c.site) }
        : i.destinationSpaceKey ? { type: "space", value: String(i.destinationSpaceKey) }
          : src.parentId && src._kind === "page" ? { type: "parent_page", value: String(src.parentId) }
            : { type: "space", value: (await c.request("GET", `/wiki/api/v2/spaces/${enc(src.spaceId)}`, { signal })).key };
      const title = String(i.title ?? "").trim();
      if (!title) throw bad("title is required.");
      const r = await c.request("POST", `/wiki/rest/api/content/${enc(src.id)}/copy`, { signal, body: {
        copyAttachments: true, copyLabels: true, copyProperties: true, copyPermissions: false, copyCustomContents: true, destination, pageTitle: title } });
      return { ok: true, id: String(r.id), title: r.title, ...(r.title !== title ? { note: `Title "${title}" was taken; Confluence used "${r.title}".` } : {}),
        version: r.version?.number, url: r._links?.webui ? `${c.site}/wiki${r._links.webui}` : undefined };
    },
  },
  {
    name: "addLabelsToConfluenceContent", product: "confluence", tier: "write", description: "Add labels to a Confluence page or blog post. Labels are words without spaces. Returns the labels after the change.",
    inputs: [CONTENT_ID, inp("labels", "array", "Labels to add", true)],
    describe: (i) => `Add labels to Confluence content ${i.contentId}: ${(i.labels ?? []).join(", ")}`,
    async run(c, i, signal) {
      const labels = (Array.isArray(i.labels) ? i.labels : []).map((x: unknown) => String(typeof x === "object" && x ? (x as any).name : x).trim()).filter(Boolean);
      if (!labels.length) throw bad("labels is required.");
      const spaced = labels.filter((x: string) => /\s/.test(x)); // Confluence would silently split "a b" into two labels
      if (spaced.length) throw bad(`Labels cannot contain spaces: ${spaced.map((x: string) => `"${x}"`).join(", ")}`, "Use a hyphen instead, e.g. release-notes.");
      const id = idOf(i, c.site);
      await c.request("POST", `/wiki/rest/api/content/${enc(id)}/label`, { signal, body: labels.map((name: string) => ({ prefix: "global", name })) });
      const p = await getDocContent(c, id, { labels: true }, signal);
      return { ok: true, contentId: id, labels: (p.labels?.results ?? []).map((l: any) => l.name) };
    },
  },
  {
    name: "removeLabelFromConfluenceContent", product: "confluence", tier: "destructive", description: "Remove one label from a Confluence page or blog post. Returns the labels after the change.",
    inputs: [CONTENT_ID, inp("label", "string", "Label to remove", true)],
    describe: (i) => `Remove label "${i.label}" from Confluence content ${i.contentId}`,
    async run(c, i, signal) {
      const id = idOf(i, c.site);
      await c.request("DELETE", `/wiki/rest/api/content/${enc(id)}/label`, { signal, query: { name: String(i.label ?? "") } });
      const p = await getDocContent(c, id, { labels: true }, signal);
      return { ok: true, contentId: id, labels: (p.labels?.results ?? []).map((l: any) => l.name) };
    },
  },
  {
    name: "listConfluenceAttachments", product: "confluence", tier: "read",
    description: "List the files attached to a Confluence page or blog post (title, media type, size, version, download URL, and the fileId and collection a media node needs).",
    inputs: [CONTENT_ID, inp("filename", "string", "Exact file name"), inp("mediaType", "string", "Media type, e.g. image/png"), inp("limit", "number", "Attachments per call (1-250, default 50)"), inp("cursor", "string", "nextCursor of a previous call")],
    async run(c, i, signal) {
      const p = await getDocContent(c, idOf(i, c.site), {}, signal);
      const r = await c.request("GET", `/wiki/api/v2/${p._coll}/${enc(p.id)}/attachments`, { signal, query: { limit: clamp(i.limit, 1, 250, 50), cursor: i.cursor, filename: i.filename, mediaType: i.mediaType } });
      const next = cursorOf(r);
      return { content: { id: String(p.id), type: typeOf(p), title: p.title },
        attachments: (r.results ?? []).map((a: any) => ({ id: a.id, title: a.title, mediaType: a.mediaType, fileSize: a.fileSize, version: a.version?.number, createdAt: a.createdAt,
          ...(a.comment ? { comment: a.comment } : {}), fileId: a.fileId, collection: `contentId-${p.id}`, downloadUrl: a.downloadLink ? `${c.site}/wiki${a.downloadLink}` : undefined })),
        ...(next ? { nextCursor: next } : {}) };
    },
  },
  {
    name: "createConfluenceAttachment", product: "confluence", tier: "write",
    description: "Upload a local file as an attachment of a Confluence page or blog post. If an attachment with the same name exists, the upload becomes a new version of it. " +
      "The result has fileId and collection: to show the file on the page, add a media node with updateConfluenceContent, e.g. " +
      "<figure data-type=\"media-single\" data-layout=\"center\"><div data-type=\"media\" data-media-type=\"file\" data-id=\"FILE_ID\" data-collection=\"COLLECTION\"></div></figure>.",
    inputs: [CONTENT_ID, inp("localFilePath", "string", "Absolute path of the local file", true), inp("fileName", "string", "Attachment name (default: the file's own name)"), inp("comment", "string", "Attachment comment")],
    describe: (i) => `UPLOAD local file ${i.localFilePath} to Confluence content ${i.contentId}${i.fileName ? ` as "${i.fileName}"` : ""}`,
    async run(c, i, signal) {
      const id = idOf(i, c.site);
      const path = String(i.localFilePath ?? i.filePath ?? "");
      if (!isAbsolute(path)) throw bad("localFilePath must be an absolute path.", "Pass the full path of the file on this machine.");
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile()) throw bad(`No file at ${path}`, "Check the path; folders cannot be uploaded.");
      if (info.size > MAX_UPLOAD_BYTES) throw bad(`File is ${Math.round(info.size / 1048576)} MB; the tool uploads up to 100 MB.`, "Upload it in the Confluence UI instead.");
      const name = String(i.fileName ?? basename(path));
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(await readFile(path))], { type: MEDIA_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream" }), name);
      form.set("minorEdit", "true");
      if (i.comment) form.set("comment", String(i.comment));
      const r = await c.request("PUT", `/wiki/rest/api/content/${enc(id)}/child/attachment`, { signal, form });
      const a = r.results?.[0] ?? r;
      return { ok: true, contentId: id, attachmentId: a.id, title: a.title, version: a.version?.number, bytes: info.size,
        ...(a.version?.number > 1 ? { replaced: `An attachment named "${a.title}" was already there: the upload became version ${a.version.number} of it, ` +
          "so every place that shows this file now shows the new one. Tell the user; the earlier file is kept in the attachment's history." } : {}),
        mediaType: a.metadata?.mediaType ?? a.extensions?.mediaType, fileId: a.extensions?.fileId, collection: `contentId-${id}`,
        downloadUrl: a._links?.download ? `${c.site}/wiki${a._links.download}` : undefined };
    },
  },
  {
    name: "listConfluenceTasks", product: "confluence", tier: "read", description: "List Confluence inline tasks (the checkboxes on pages), optionally of one page or blog post and by status.",
    inputs: [inp("page-id", "string", "Only tasks on this page"), inp("blogpost-id", "string", "Only tasks on this blog post"), inp("spaceId", "string", "Only tasks in this space"),
      inp("status", "string", "complete or incomplete", false, ["complete", "incomplete"]), inp("assigned-to", "string", "Account id the task is assigned to"),
      inp("limit", "number", "Tasks per call (1-250, default 50)"), inp("cursor", "string", "nextCursor of a previous call")],
    async run(c, i, signal) {
      const r = await c.request("GET", "/wiki/api/v2/tasks", { signal, query: { "page-id": pick(i, "page-id", "pageId"), "blogpost-id": pick(i, "blogpost-id", "blogpostId"),
        "space-id": pick(i, "spaceId", "space-id"), status: i.status, "assigned-to": pick(i, "assigned-to", "assignedTo"), "body-format": ADF, limit: clamp(i.limit, 1, 250, 50), cursor: i.cursor } });
      const next = cursorOf(r);
      return { results: (r.results ?? []).map((t: any) => ({ id: t.id, localId: t.localId, status: t.status, pageId: t.pageId, blogPostId: t.blogPostId, spaceId: t.spaceId,
        assignedTo: t.assignedTo, dueAt: t.dueAt, createdAt: t.createdAt, completedAt: t.completedAt, text: nodeText(toDoc(t.body?.[ADF]?.value)).replace(/\s+/g, " ").trim() })),
        ...(next ? { nextCursor: next } : {}) };
    },
  },
  ...(["complete", "incomplete"] as const).map((status): Operation => ({
    name: status === "complete" ? "completeConfluenceTask" : "reopenConfluenceTask", product: "confluence", tier: status === "complete" ? "write" : "destructive",
    description: status === "complete" ? "Mark a Confluence inline task as complete." : "Reopen a completed Confluence inline task (mark it incomplete).",
    inputs: [inp("taskId", "string", "Task id (from listConfluenceTasks)", true)],
    describe: (i) => `${status === "complete" ? "Complete" : "Reopen"} Confluence task ${i.taskId}`,
    async run(c, i, signal) {
      const t = await c.request("PUT", `/wiki/api/v2/tasks/${enc(String(i.taskId ?? ""))}`, { signal, body: { status } });
      return { ok: true, taskId: String(t.id), status: t.status, pageId: t.pageId };
    },
  })),
  {
    name: "resolveLegacyLink", product: "system", tier: "read",
    description: "Translate a Jira or Confluence link, including links from the old Data Center site, to the current Cloud object. Jira keys carry over (ABC-123 stays ABC-123). " +
      "Confluence page ids do NOT carry over: links like /display/SPACE/Title are resolved by space + title; links like viewpage.action?pageId=N only if a title is known. (Not part of Atlassian's own tool set.)",
    inputs: [inp("url", "string", "Any Jira / Confluence URL (Cloud or old Data Center)", true), inp("title", "string", "Page title, if known (helps old pageId links)")],
    async run(c, i, signal) {
      const url = new URL(String(i.url));
      const legacy = (c.cfg.legacyDcUrls ?? []).some((b) => String(i.url).startsWith(b.replace(/\/+$/, "")));
      const origin = legacy ? "data-center" : url.origin === new URL(c.site).origin ? "cloud" : "unknown";
      const key = String(i.url).match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/)?.[1] ?? url.searchParams.get("selectedIssue");
      if (key) {
        try {
          const is = await c.request("GET", `/rest/api/3/issue/${enc(key)}`, { signal, query: { fields: "summary,status" } });
          return { origin, kind: "jira_issue", key: is.key, summary: is.fields?.summary, status: is.fields?.status?.name, url: `${c.site}/browse/${is.key}` };
        } catch (e) {
          if (e instanceof AtlassianError && e.status === 404) return { origin, kind: "jira_issue", key, found: false, guidance: "Issue key not on Cloud (project may not be migrated or no permission)." };
          throw e;
        }
      }
      const disp = url.pathname.match(/\/display\/([^/]+)\/([^/]+)/);
      const cloudPage = url.pathname.match(/\/spaces\/([^/]+)\/pages\/(\d+)/);
      const pageIdParam = url.searchParams.get("pageId");
      // A content id is only taken from a link of this site: on a link of any other site the same number names other content here.
      if (cloudPage && origin === "cloud") return { origin, kind: "confluence_page", contentId: cloudPage[2], spaceKey: cloudPage[1], url: i.url };
      let spaceKey: string | undefined, title: string | undefined = i.title;
      if (disp) { spaceKey = decodeURIComponent(disp[1]); title ??= decodeURIComponent(disp[2].replace(/\+/g, " ")); }
      if (url.searchParams.get("spaceKey")) spaceKey = url.searchParams.get("spaceKey")!;
      if (url.searchParams.get("title")) title ??= url.searchParams.get("title")!;
      if (!title && pageIdParam && origin === "cloud") return { origin, kind: "confluence_page", contentId: pageIdParam, url: i.url };
      if (!title) return { origin, kind: "confluence_page", found: false, oldPageId: pageIdParam ?? cloudPage?.[2],
        guidance: origin === "unknown"
          ? `This link is on ${url.host}, not on ${new URL(c.site).host}: its page id names something else on this site, so it is not used. Give the page title (or search with searchConfluence).`
          : "Old Data Center page ids do not exist on Cloud. Give the page title (or search with searchConfluence) to find it." };
      const cql = `title = "${cqlEscape(title)}" AND type in (page, blogpost)` + (spaceKey ? ` AND space = "${cqlEscape(spaceKey)}"` : "");
      const r = await c.request("GET", "/wiki/rest/api/search", { signal, query: { cql, limit: 5 } });
      const matches = (r.results ?? []).map((x: any) => ({ contentId: x.content?.id, title: x.title, space: x.resultGlobalContainer?.title, url: `${c.site}/wiki${x.url}` }));
      return { origin, kind: "confluence_page", found: matches.length > 0, matches, cql };
    },
  },
];

export const CONFLUENCE_OPERATIONS: Operation[] = [...COMMENT_OPS, ...TREE_OPS];
