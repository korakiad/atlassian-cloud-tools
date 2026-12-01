// The rules about the operation, checked against a fake Confluence: what is sent, and what is refused before anything is sent.
import assert from "node:assert/strict";
import { AtlassianClient, AtlassianError } from "../src/core/client";
import { findOperations, OPERATIONS } from "../src/core/catalog";
import { contentIdFrom } from "../src/core/confluence";
import { toResultParts } from "../src/core/format";
import { issueKeyFrom } from "../src/core/jira";
import { TOOLS } from "../src/core/tools";

let n = 0;
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);
const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

interface Call { method: string; path: string; query?: any; body?: any }
/** A client whose requests are answered by `answer`; every request is recorded. */
function fake(answer: (call: Call) => any): { c: AtlassianClient; calls: Call[] } {
  const calls: Call[] = [];
  const c = new AtlassianClient({ siteUrl: "https://example.atlassian.net", email: "e", apiToken: "t" });
  (c as any).request = async (method: string, path: string, opts: any = {}) => {
    const call = { method, path, query: opts.query, body: opts.body };
    calls.push(call);
    const r = answer(call);
    if (r instanceof Error) throw r;
    return r;
  };
  return { c, calls };
}
const notFound = () => new AtlassianError(404, "not found", "");
const adf = (...content: any[]) => JSON.stringify({ type: "doc", version: 1, content });
const para = (id: string, text: string) => ({ type: "paragraph", attrs: { localId: id }, content: [{ type: "text", text }] });
const MACRO = { type: "extension", attrs: { extensionType: "x", extensionKey: "toc", parameters: { macroParams: { a: { value: "1" } }, strange: [1, { deep: null }] }, localId: "m1" } };
const UNKNOWN = { type: "brandNewNode", attrs: { anything: true }, content: [{ type: "text", text: "kept" }] };
const page = (over: any = {}) => ({ id: "100", status: "current", title: "T", spaceId: "9", parentId: "1", version: { number: 4, createdAt: "2026-01-01T00:00:00.000Z" },
  body: { atlas_doc_format: { value: adf(para("a", "A"), MACRO, UNKNOWN, para("z", "Z")) } }, _links: { webui: "/spaces/S/pages/100/T", editui: "/pages/resumedraft.action?draftId=100" }, ...over });
/** Confluence with one published page 100 (and optionally a draft of it). */
const site = (opts: { draft?: any; put?: (call: Call) => any } = {}) => fake((call) => {
  if (call.method === "GET" && call.path === "/wiki/api/v2/pages/100") return call.query?.["get-draft"] ? opts.draft ?? notFound() : page();
  if (call.method === "PUT" && call.path === "/wiki/api/v2/pages/100") return opts.put ? opts.put(call) : { ...page(), status: call.body.status, title: call.body.title, version: { number: call.body.version.number, createdAt: "2026-01-02T00:00:00.000Z" } };
  return notFound();
});

test("read: html with ids, token of the version; summary is the default", async () => {
  const { c } = site();
  const r: any = await tool("getConfluenceContent").run(c, { content_url: "https://example.atlassian.net/wiki/spaces/S/pages/100/T", detail: "full" });
  assert.equal(r.snapshotToken, "v:4");
  assert.equal(r.body.value.split("\n")[0], '<p data-local-id="a">A</p>');
  assert.deepEqual(r.body.unconvertedNodes.map((x: any) => x.type), ["brandNewNode"], "a node type nobody knows is reported and sent whole");
  assert.match(r.body.value, /data-type="adf-node" data-adf-node='\{"type":"brandNewNode"/);
  const s: any = await tool("getConfluenceContent").run(c, { content_id: "100" });
  assert.equal(s.detail, "summary");
  assert.equal(s.summary.excerpt, "A kept Z");
});

test("update: the token is checked before anything else, and a stale one saves nothing", async () => {
  const { c, calls } = site();
  const r: any = await tool("updateConfluenceContent").run(c, { contentId: "100", snapshotToken: "v:3", edits: [{ name: "deleteNode", localId: "nope" }] });
  assert.equal(r.reason, "snapshot_stale", "stale wins over an unresolved id: ids of an old read mean nothing");
  assert.deepEqual(r.currentSnapshot, { token: "v:4" });
  assert.equal(calls.filter((x) => x.method !== "GET").length, 0);
});

test("update by edits: only the named node changes; every other node is sent back as it was read", async () => {
  const { c, calls } = site();
  const r: any = await tool("updateConfluenceContent").run(c, { contentId: "100", snapshotToken: "v:4", versionMessage: "m", edits: [{ name: "replaceNode", localId: "a", value: "<p>A <strong>new</strong></p>" }] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot, { token: "v:5" });
  const put = calls.find((x) => x.method === "PUT")!;
  assert.deepEqual([put.body.status, put.body.version.number, put.body.version.message, put.body.title, put.body.body.representation], ["current", 5, "m", "T", "atlas_doc_format"]);
  const sent = JSON.parse(put.body.body.value).content;
  assert.deepEqual(sent[1], MACRO);
  assert.deepEqual(sent[2], UNKNOWN, "the unknown node went back untouched: no id added, nothing removed");
  assert.deepEqual(sent[3], para("z", "Z"));
  assert.deepEqual(sent[0], { type: "paragraph", attrs: { localId: "a" }, content: [{ type: "text", text: "A " }, { type: "text", text: "new", marks: [{ type: "strong" }] }] });
});

test("update refusals send nothing", async () => {
  const cases: Array<[any, string]> = [
    [{ snapshotToken: "v:4", edits: [{ name: "deleteNode", localId: "nope" }] }, "granular_edit_unresolved"],
    [{ snapshotToken: "v:4", edits: [{ name: "replaceNode", localId: "a", value: "<p><blink>x</blink></p>" }] }, "validation_failed"],
    [{ snapshotToken: "v:4", edits: [{ name: "deleteNode", localId: "a" }], body: { value: "<p>x</p>" } }, "validation_failed"],
    [{ snapshotToken: "v:4" }, "validation_failed"], [{ edits: [{ name: "deleteNode", localId: "a" }] }, "validation_failed"],
    [{ snapshotToken: "4", edits: [{ name: "deleteNode", localId: "a" }] }, "validation_failed"],
    [{ snapshotToken: "v:4", body: { format: "html", value: "" } }, "validation_failed"],
    [{ snapshotToken: "v:4", body: { format: "markdown", value: "plain" } }, "markdown_would_lose_content"],
  ];
  for (const [input, reason] of cases) {
    const { c, calls } = site();
    const r: any = await tool("updateConfluenceContent").run(c, { contentId: "100", ...input });
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.equal(r.reason, reason, JSON.stringify(input));
    assert.equal(calls.filter((x) => x.method !== "GET").length, 0, JSON.stringify(input));
  }
});

test("update: trashed content is not written; a save answered with something else is an error", async () => {
  const trashed = fake((call) => (call.method === "GET" ? page({ status: "trashed" }) : notFound()));
  const r: any = await tool("updateConfluenceContent").run(trashed.c, { contentId: "100", snapshotToken: "v:4", title: "X" });
  assert.equal(r.reason, "not_editable");
  assert.equal(trashed.calls.filter((x) => x.method !== "GET").length, 0);
  const odd = site({ put: () => ({ ...page(), version: { number: 4 } }) }); // what Confluence answers when a save restores a trashed page
  await assert.rejects(() => tool("updateConfluenceContent").run(odd.c, { contentId: "100", snapshotToken: "v:4", title: "X" }), (e: any) => e instanceof AtlassianError && e.status === 502);
  const refused = site({ put: () => new AtlassianError(400, "Error converting ADF", "") });
  assert.equal(((await tool("updateConfluenceContent").run(refused.c, { contentId: "100", snapshotToken: "v:4", title: "X" })) as any).reason, "validation_failed");
  const raced = site({ put: () => new AtlassianError(409, "conflict", "") });
  assert.equal(((await tool("updateConfluenceContent").run(raced.c, { contentId: "100", snapshotToken: "v:4", title: "X" })) as any).reason, "snapshot_stale");
});

test("drafts: a published token starts a draft only where there is none; a draft token is the time of its last save", async () => {
  const none = site();
  const started: any = await tool("updateConfluenceContent").run(none.c, { contentId: "100", snapshotToken: "v:4", draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>d</p>" }] });
  assert.equal(started.ok, true);
  const put = none.calls.find((x) => x.method === "PUT")!;
  assert.deepEqual([put.body.status, put.body.version.number], ["draft", 1]);
  const draft = page({ status: "draft", version: { number: 1, createdAt: "2026-02-02T00:00:00.000Z" } });
  const has = site({ draft });
  const refused: any = await tool("updateConfluenceContent").run(has.c, { contentId: "100", snapshotToken: "v:4", draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>d</p>" }] });
  assert.equal(refused.reason, "validation_failed");
  assert.equal(has.calls.filter((x) => x.method !== "GET").length, 0);
  const read: any = await tool("getConfluenceContent").run(has.c, { content_id: "100", detail: "full", draft: true });
  assert.equal(read.snapshotToken, `d1:${Date.parse("2026-02-02T00:00:00.000Z")}`);
  const stale: any = await tool("updateConfluenceContent").run(has.c, { contentId: "100", snapshotToken: "d1:1", draft: true, title: "X" });
  assert.equal(stale.reason, "snapshot_stale");
  const publish: any = await tool("updateConfluenceContent").run(has.c, { contentId: "100", snapshotToken: read.snapshotToken, edits: [{ name: "appendNodeToEnd", value: "<p>d</p>" }] });
  assert.equal(publish.reason, "draft_publish_not_supported", "the draft of published content may lack edits published since: publishing it is left to the editor");
  assert.equal(has.calls.filter((x) => x.method !== "GET").length, 0);
  const save: any = await tool("updateConfluenceContent").run(has.c, { contentId: "100", snapshotToken: read.snapshotToken, draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>d</p>" }] });
  assert.equal(save.ok, true);
  const p2 = has.calls.filter((x) => x.method === "PUT").at(-1)!;
  assert.deepEqual([p2.body.status, p2.body.version.number], ["draft", 1]);
  // Content that was never published: stays a draft, or is published at version 1 when asked.
  const fresh = () => fake((call) => (call.method === "GET" && call.path === "/wiki/api/v2/pages/100" ? draft : call.method === "PUT" ? { ...draft, status: call.body.status, version: { number: 1, createdAt: "2026-02-03T00:00:00.000Z" } } : notFound()));
  const stay = fresh();
  await tool("updateConfluenceContent").run(stay.c, { contentId: "100", snapshotToken: read.snapshotToken, title: "X" });
  assert.equal(stay.calls.find((x) => x.method === "PUT")!.body.status, "draft");
  const go = fresh();
  await tool("updateConfluenceContent").run(go.c, { contentId: "100", snapshotToken: read.snapshotToken, draft: false, title: "X" });
  assert.deepEqual([go.calls.find((x) => x.method === "PUT")!.body.status, go.calls.find((x) => x.method === "PUT")!.body.version.number], ["current", 1]);
});

test("create: a page is a draft unless draft=false; ids are in the document from the start", async () => {
  const mk = () => fake((call) => (call.method === "POST" ? { id: "200", status: call.body.status, title: call.body.title, spaceId: call.body.spaceId, parentId: call.body.parentId, version: { number: 1, createdAt: "2026-03-03T00:00:00.000Z" }, _links: {} }
    : call.path === "/wiki/api/v2/pages/1" ? { spaceId: "9" } : notFound()));
  const a = mk();
  const r: any = await tool("createConfluenceContent").run(a.c, { contentType: "page", title: "New", parent: { parentContentId: "1" }, body: { format: "html", value: "<h1>T</h1><p>x</p>" } });
  const post = a.calls.find((x) => x.method === "POST")!;
  assert.deepEqual([post.path, post.body.status, post.body.spaceId, post.body.parentId, r.content.status], ["/wiki/api/v2/pages", "draft", "9", "1", "draft"]);
  assert.ok(JSON.parse(post.body.body.value).content.every((x: any) => /^[0-9a-f]{12}$/.test(x.attrs.localId)));
  assert.match(r.snapshot.token, /^d1:\d+$/);
  const b = mk();
  await tool("createConfluenceContent").run(b.c, { contentType: "page", title: "New", parent: { spaceId: "9" }, draft: false });
  assert.equal(b.calls.find((x) => x.method === "POST")!.body.status, "current");
  const bad: any = await tool("createConfluenceContent").run(mk().c, { contentType: "page", title: "New", parent: { spaceId: "9" }, body: { value: "<center>x</center>" } });
  assert.equal(bad.reason, "validation_failed");
});

test("ids and keys from what a user pastes", () => {
  const site = "https://example.atlassian.net";
  assert.equal(contentIdFrom("12345", site), "12345");
  assert.equal(contentIdFrom(`${site}/wiki/spaces/ENG/pages/360450/Some+Title`, site), "360450");
  assert.equal(contentIdFrom(`${site}/wiki/spaces/ENG/blog/2026/11/05/777/Post`, site), "777");
  assert.equal(contentIdFrom(`${site}/wiki/pages/viewpage.action?pageId=42`, site), "42");
  assert.equal(contentIdFrom(`${site}/wiki/spaces/ENG/folder/55`, site), "55");
  assert.equal(contentIdFrom(`${site}/wiki/x/0IFT`, site), "5472720");
  assert.throws(() => contentIdFrom("https://other.atlassian.net/wiki/spaces/A/pages/1/T", site), /other\.atlassian\.net/);
  assert.throws(() => contentIdFrom("", site));
  assert.equal(issueKeyFrom("https://example.atlassian.net/browse/ABC-12?focusedCommentId=1"), "ABC-12");
  assert.equal(issueKeyFrom("abc_2-7"), "abc_2-7");
  assert.throws(() => issueKeyFrom("not a key"));
});

test("catalog: discover finds an operation; a tier runs only through its own tool; unknown inputs are named", async () => {
  assert.equal(findOperations("reply to a confluence comment")[0].name, "createConfluenceComment");
  assert.equal(findOperations("list jira transitions")[0].name, "listJiraIssueTransitions");
  assert.equal(findOperations("upload attachment")[0].name, "createConfluenceAttachment");
  assert.ok(findOperations("children of a page").some((o) => o.name === "getConfluenceContentDescendants"));
  assert.equal(new Set(OPERATIONS.map((o) => o.name)).size, OPERATIONS.length);
  const { c } = site();
  const d: any = await tool("discover").run(c, { query: "confluence page versions" });
  assert.equal(d.results[0].executeTool, "executeRead");
  await assert.rejects(() => tool("executeRead").run(c, { name: "createConfluenceComment", inputs: {} }), /executeWrite/);
  await assert.rejects(() => tool("executeWrite").run(c, { name: "noSuchOperation" }), /no operation/);
  await assert.rejects(() => tool("executeRead").run(c, { name: "getConfluenceComment", inputs: { commentID: "1", wrong: 1 } }), /no input named commentID, wrong/);
  await assert.rejects(() => tool("executeRead").run(c, { name: "getConfluenceComment", inputs: {} }), /needs commentId/);
  const g: any = await tool("executeRead").run(c, { name: "getContentFormatGuide", inputs: { toolName: "updateConfluenceContent" } });
  assert.match(g.body, /replaceNode/);
  assert.equal(tool("executeRead").readOnly, true);
  assert.equal(tool("executeWrite").readOnly, false);
  assert.equal(tool("executeDestructive").readOnly, false);
  for (const t of TOOLS) assert.match(t.name, /^[A-Za-z][A-Za-z0-9]*$/);
});

test("a large body goes to the chat as text of its own, also when it sits under body.value", () => {
  const html = "<p>line</p>\n".repeat(2000);
  const parts = toResultParts({ id: "1", body: { format: "html", value: html }, metadata: { url: "u" } });
  assert.equal(parts.length, 2);
  assert.equal(parts[1], html);
  assert.equal(JSON.parse(parts[0]).body.format, "html");
  assert.match(JSON.parse(parts[0]).body.value, /^\[\d+ chars/);
  assert.equal(toResultParts({ id: "1", body: { format: "html", value: "<p>small</p>" } }).length, 1);
});

(async () => {
  for (const [name, fn] of tests) { try { await fn(); n++; } catch (e) { console.error(`FAIL ${name}`); throw e; } }
  console.log(`tools: ${n} tests passed`);
})().catch((e) => { console.error(e); process.exitCode = 1; });
