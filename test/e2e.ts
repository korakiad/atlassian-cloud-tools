// Live test of the tools against a real site (no VS Code needed). It creates test content under E2E_PARENT and leaves it there.
// Credentials: env ATL_SITE, ATL_CRED_FILE (one line "email:token"), E2E_PARENT (id of a page to create under).
// E2E_JIRA_PROJECT (a project key) also runs the Jira part, which creates and transitions one issue in that project.
import { readFileSync, writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AtlassianClient, AtlassianError } from "../src/core/client";
import { TOOLS } from "../src/core/tools";
import { sameNode } from "../src/core/adf/schema";

const site = process.env.ATL_SITE!;
const [email, ...rest] = readFileSync(process.env.ATL_CRED_FILE!, "utf8").replace(/^﻿/, "").trim().split(":");
const c = new AtlassianClient({ siteUrl: site, email, apiToken: rest.join(":") });
const PARENT = process.env.E2E_PARENT!;
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

let failed = 0, passed = 0;
function ok(name: string, cond: unknown, detail?: unknown) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail !== undefined ? "\n       " + (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 900) : ""}`); }
}
async function call(name: string, input: any): Promise<any> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  try { return await t.run(c, input); }
  catch (e) { if (e instanceof AtlassianError) return { thrown: true, status: e.status, error: e.message, guidance: e.guidance }; throw e; }
}
const exec = (tier: "Read" | "Write" | "Destructive", name: string, inputs: any = {}) => call(`execute${tier}`, { name, inputs });
const adfOf = async (id: string, draft = false) => JSON.parse((await c.request("GET", `/wiki/api/v2/pages/${id}`, { query: { "body-format": "atlas_doc_format", ...(draft ? { "get-draft": true } : {}) } })).body.atlas_doc_format.value);
const idIn = (html: string, re: RegExp) => html.match(re)?.[1];
/** Confluence itself re-orders the marks of a text and rewrites the _parentId of a macro on every save: neither is content. */
const settle = (n: any): any => {
  const out = structuredClone(n);
  const walk = (x: any) => { if (x.marks) x.marks.sort((p: any, q: any) => p.type.localeCompare(q.type)); delete x.attrs?.parameters?.macroParams?._parentId; (x.content ?? []).forEach(walk); };
  walk(out);
  return out;
};
const same = (a: any, b: any) => sameNode(settle(a), settle(b));
const byId = (doc: any, id: string): any => { let hit: any; const walk = (n: any) => { if (n.attrs?.localId === id) hit = n; (n.content ?? []).forEach(walk); }; walk(doc); return hit; };

const RICH = `<h1>E2E ${stamp}</h1>
<p>Press &lt;Enter&gt; to continue. Compare a&lt;b and x&gt;y. See <a href="https://example.com/report?year=2026&amp;team=a">the report</a>.</p>
<p>Due <time datetime="2026-12-05">x</time> state <span data-type="status" data-color="red">BLOCKED</span> mark <span data-type="emoji" data-shortname=":thumbsup:" data-emoji-id="1f44d" data-emoji-text="👍">👍</span> <strong>bold <em>both</em></strong> <s>old</s> <code>code</code> H<sub>2</sub>O <span style="color: #bf2600">red</span></p>
<h2>Tasks</h2>
<ul data-type="task-list"><li data-type="task-item"><input type="checkbox"> first task</li><li data-type="task-item"><input type="checkbox" checked> second task</li></ul>
<ul data-type="decision-list"><li data-type="decision-item" data-state="DECIDED">We go with option B</li></ul>
<h2>Panel</h2>
<div data-type="panel-warning"><p>WARNING-PANEL: do not deploy on Friday</p></div>
<details><summary>More</summary><p>inside expand</p></details>
<h2>Table</h2>
<table><thead><tr><th><p>Name</p></th><th><p>Value</p></th></tr></thead><tbody><tr><td rowspan="2"><p>MERGED</p></td><td><p>a|b</p></td></tr><tr><td><ul><li><p>li1</p></li><li><p>li2</p></li></ul></td></tr></tbody></table>
<h2>Code</h2>
<pre><code class="language-java">int a = b &lt; c ? 1 : 2; // x &amp; y
  indented</code></pre>
<section data-type="layout-two-equal"><div data-type="column"><p>LEFT</p></div><div data-type="column"><p>RIGHT</p></div></section>
<div data-type="extension" data-extension-type="com.atlassian.confluence.macro.core" data-extension-key="toc" data-parameters='{"macroParams":{"maxLevel":{"value":"2"}}}'></div>
<blockquote><p>quoted</p></blockquote><hr>
<p>Last paragraph.</p>`;

async function confluence() {
  console.log("\n== create (draft by default) ==");
  const made = await call("createConfluenceContent", { contentType: "page", title: `ACT e2e clone ${stamp}`, parent: { parentContentId: PARENT }, body: { format: "html", value: RICH } });
  ok("create ok, status draft", made.ok && made.content?.status === "draft", made);
  const id: string = made.content.id;
  ok("draft token d1", /^d1:\d+$/.test(made.snapshot?.token ?? ""), made.snapshot);

  console.log("\n== read the draft ==");
  let r = await call("getConfluenceContent", { content_id: id, detail: "full" });
  ok("read draft full html", r.status === "draft" && r.body?.format === "html", r);
  let html: string = r.body.value;
  ok("no unconverted nodes", !r.body.unconvertedNodes, r.body.unconvertedNodes);
  ok("angle brackets kept as text", html.includes("Press &lt;Enter&gt; to continue. Compare a&lt;b and x&gt;y."), html.slice(0, 600));
  ok("link with & kept", html.includes('href="https://example.com/report?year=2026&amp;team=a"'));
  ok("date, status, emoji present", /datetime="2026-12-05">December 5, 2026</.test(html) && /data-type="status" data-color="red"[^>]*>BLOCKED</.test(html) && html.includes('data-shortname=":thumbsup:"'), html.slice(0, 1200));
  ok("task states", /<input type="checkbox"> first task/.test(html) && /<input type="checkbox" checked> second task/.test(html));
  ok("decision, panel, expand, layout, macro, code", html.includes('data-state="DECIDED"') && html.includes('data-type="panel-warning"') && html.includes("<summary>More</summary>") &&
    html.includes('data-type="layout-two-equal"') && html.includes('data-extension-key="toc"') && html.includes("int a = b &lt; c ? 1 : 2; // x &amp; y\n  indented"), html);
  ok("every block has an id", !/<(p|h[1-6]|ul|ol|li|table|tr|td|th|pre|div|section|details|blockquote|hr)(?![^>]*data-local-id)[\s>]/.test(html.replace(/<div data-type="media"[^>]*>/g, "")), html.match(/<(p|h[1-6]|ul|ol|li|table|tr|td|th|pre|div|section|details|blockquote|hr)(?![^>]*data-local-id)[\s>][^>]*>/)?.[0]);

  console.log("\n== edit the draft by node id, then publish ==");
  const lastP = idIn(html, /<p data-local-id="([^"]+)">Last paragraph\.<\/p>/)!;
  const upd1 = await call("updateConfluenceContent", { contentId: id, snapshotToken: r.snapshotToken, edits: [{ name: "replaceNode", localId: lastP, value: "<p>Last paragraph, edited in the draft.</p>" }] });
  ok("draft edit stays a draft", upd1.ok && upd1.content?.status === "draft", upd1);
  const pub = await call("updateConfluenceContent", { contentId: id, snapshotToken: upd1.snapshot?.token, draft: false, edits: [{ name: "appendNodeToEnd", value: "<p>Appended at publish.</p>" }] });
  ok("draft=false publishes at version 1", pub.ok && pub.content?.status === "current" && pub.snapshot?.token === "v:1", pub);

  console.log("\n== read published: summary, outline, full ==");
  r = await call("getConfluenceContent", { content_id: id });
  ok("summary by default", r.detail === "summary" && r.summary?.excerpt?.includes("Press <Enter> to continue") && r.summary.excerpt.includes("Due December 5, 2026 state BLOCKED mark 👍") && r.summary.sectionCount === 5, r.summary);
  r = await call("getConfluenceContent", { content_url: `${site}/wiki/spaces/X/pages/${id}/whatever`, detail: "outline" });
  ok("outline has level, text, localId", r.outline?.length === 5 && r.outline[1].text === "Tasks" && r.outline[1].level === 2 && !!r.outline[1].localId, r.outline);
  r = await call("getConfluenceContent", { content_id: id, detail: "full" });
  html = r.body.value;
  ok("published full, token v:1", r.snapshotToken === "v:1" && html.includes("Last paragraph, edited in the draft.") && html.includes("Appended at publish."), r.snapshotToken);
  const before = await adfOf(id);

  console.log("\n== edits on the published page ==");
  const panelP = idIn(html, /<p data-local-id="([^"]+)">WARNING-PANEL/)!;
  const task1 = idIn(html, /<li data-local-id="([^"]+)" data-type="task-item"><input type="checkbox"> first task/)!;
  const h2Code = idIn(html, /<h2 data-local-id="([^"]+)">Code<\/h2>/)!;
  const quote = idIn(html, /<blockquote data-local-id="([^"]+)">/)!;
  const hr = idIn(html, /<hr data-local-id="([^"]+)">/)!;
  const h2Panel = idIn(html, /<h2 data-local-id="([^"]+)">Panel<\/h2>/)!;
  const edits = [
    { name: "replaceNode", localId: panelP, value: '<p>WARNING-PANEL: <strong>may</strong> deploy on <span data-type="status" data-color="green">MONDAY</span></p>' },
    { name: "setAttrs", localId: task1, arguments: { attrs: { state: "DONE" } } },
    { name: "insertNodeAfter", localId: h2Code, value: "<p>Inserted after the Code heading.</p><p>And a second one.</p>" },
    { name: "moveNode", localId: quote, arguments: { targetLocalId: h2Panel, position: "before" } },
    { name: "removeNodes", arguments: { localIds: [hr] } },
  ];
  const dry = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:1", dryRun: true, edits });
  ok("dryRun validates and returns html, saves nothing", dry.ok && dry.reason === "dry_run_validated" && dry.body?.value.includes("MONDAY") && (await adfOf(id)).content.length === before.content.length, dry);
  const e1 = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:1", versionMessage: "e2e edits", edits });
  ok("edits saved as v2", e1.ok && e1.snapshot?.token === "v:2" && e1.content?.version?.number === 2, e1);
  const after = await adfOf(id);
  const untouched = before.content.filter((n: any) => !["panel", "taskList", "blockquote", "rule"].includes(n.type));
  ok("every untouched top-level node is identical after the edit", untouched.every((n: any) => { const m = byId(after, n.attrs.localId); return m && same(m, n); }),
    untouched.filter((n: any) => { const m = byId(after, n.attrs.localId); return !(m && same(m, n)); }).map((n: any) => [n.type, n.attrs?.localId]));
  ok("edited nodes changed as asked", byId(after, task1)?.attrs?.state === "DONE" && byId(after, panelP)?.content?.some((x: any) => x.type === "status" && x.attrs.text === "MONDAY") &&
    !byId(after, hr) && after.content.findIndex((n: any) => n.attrs?.localId === quote) < after.content.findIndex((n: any) => n.attrs?.localId === h2Panel), after.content.map((n: any) => n.type));
  ok("ids of the read still name the same nodes after the edit", byId(after, lastP)?.content?.[0]?.text === "Last paragraph, edited in the draft." && byId(after, h2Code)?.content?.[0]?.text === "Code");

  console.log("\n== refusals ==");
  let x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:1", edits: [{ name: "deleteNode", localId: lastP }] });
  ok("old token → snapshot_stale with the current token", x.ok === false && x.reason === "snapshot_stale" && x.currentSnapshot?.token === "v:2", x);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:2", edits: [{ name: "deleteNode", localId: lastP }, { name: "deleteNode", localId: "nope000000" }] });
  ok("unknown id → granular_edit_unresolved, nothing saved", x.ok === false && x.reason === "granular_edit_unresolved" && !!byId(await adfOf(id), lastP), x);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:2", edits: [{ name: "replaceNode", localId: lastP, value: '<p>x <font color="red">y</font> <span class="z">q</span></p>' }] });
  ok("unknown element / attribute → validation_failed naming it", x.ok === false && x.reason === "validation_failed" && /<font>/.test(x.guidance) && /class/.test(x.guidance), x);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:2", edits: [{ name: "frobnicate", localId: lastP }] });
  ok("unknown edit name → validation_failed", x.ok === false && x.reason === "validation_failed", x);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:2", body: { format: "markdown", value: "# Only this\n\ntext" } });
  ok("markdown over rich content → refused with lostFeatures", x.ok === false && x.reason === "markdown_would_lose_content" && x.lostFeatures?.includes("panel"), x);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:2", body: { format: "html", value: "  " } });
  ok("empty body → refused", x.ok === false && x.reason === "validation_failed", x);
  x = await call("updateConfluenceContent", { contentId: id, edits: [{ name: "deleteNode", localId: lastP }] });
  ok("no token → validation_failed", x.ok === false && x.reason === "validation_failed", x);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:2", edits: [{ name: "replaceNode", localId: task1, value: "<p>a paragraph where a task belongs</p>" }] });
  ok("wrong kind of node for the place → refused, nothing saved", x.ok === false && (await adfOf(id)).content.length === after.content.length, x);

  console.log("\n== whole-body html round trip, title, markdown read ==");
  r = await call("getConfluenceContent", { content_id: id, detail: "full" });
  const u2 = await call("updateConfluenceContent", { contentId: id, snapshotToken: r.snapshotToken, title: `ACT e2e clone ${stamp} renamed`, body: { format: "html", value: r.body.value.replace("LEFT", "LEFT-CHANGED") } });
  ok("whole body saved with new title", u2.ok && u2.snapshot?.token === "v:3" && u2.content.title.endsWith("renamed"), u2);
  const after3 = await adfOf(id);
  const diff3 = after.content.filter((n: any) => { const m = byId(after3, n.attrs.localId); return !(m && same(m, n)); }).map((n: any) => n.type);
  ok("only the changed node differs after a whole-body round trip", diff3.length === 1 && diff3[0] === "layoutSection", diff3);
  const t3 = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:3", title: `ACT e2e clone ${stamp}` });
  ok("title-only update keeps the body", t3.ok && same({ type: "doc", content: (await adfOf(id)).content }, { type: "doc", content: after3.content }), t3);
  r = await call("getConfluenceContent", { content_id: id, detail: "full", content_format: "markdown" });
  ok("markdown read flags what it lost", r.body.format === "markdown" && r.body.lossyConversion === true && r.body.lostFeatures.includes("status") && r.body.value.includes("- [x] first task") && r.body.value.includes("| Name | Value |"), r.body);

  console.log("\n== draft of a published page ==");
  let d = await call("getConfluenceContent", { content_id: id, detail: "full", draft: true });
  ok("no draft yet: the draft read is the published version", d.status === "current" && d.snapshotToken === "v:4" && /no draft/.test(d.note ?? ""), d);
  const ds0 = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:4", draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>DRAFT-ONLY text.</p>" }] });
  ok("a published token starts a draft; published page unchanged", ds0.ok && ds0.content?.status === "draft" && !JSON.stringify(await adfOf(id)).includes("DRAFT-ONLY") && JSON.stringify(await adfOf(id, true)).includes("DRAFT-ONLY"), ds0);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:4", draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>x</p>" }] });
  ok("once a draft exists, a draft save with a published token is refused", x.ok === false && x.reason === "validation_failed", x);
  d = await call("getConfluenceContent", { content_id: id, detail: "full", draft: true });
  ok("draft read gives a d1 token and the draft's text", d.status === "draft" && /^d1:/.test(d.snapshotToken) && d.body.value.includes("DRAFT-ONLY"), d.snapshotToken);
  const ds = await call("updateConfluenceContent", { contentId: id, snapshotToken: d.snapshotToken, draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>Second draft save.</p>" }] });
  ok("draft saved again", ds.ok && ds.content?.status === "draft" && /^d1:/.test(ds.snapshot?.token ?? ""), ds);
  x = await call("updateConfluenceContent", { contentId: id, snapshotToken: d.snapshotToken, draft: true, edits: [{ name: "appendNodeToEnd", value: "<p>y</p>" }] });
  ok("stale draft token → snapshot_stale", x.ok === false && x.reason === "snapshot_stale", x);
  const pe = await call("updateConfluenceContent", { contentId: id, snapshotToken: "v:4", edits: [{ name: "appendNodeToEnd", value: "<p>PUBLISHED-WHILE-DRAFT-PENDING.</p>" }] });
  ok("the published page can still be edited while a draft is pending", pe.ok && pe.snapshot?.token === "v:5", pe);
  d = await call("getConfluenceContent", { content_id: id, detail: "full", draft: true });
  console.log(`       (the pending draft ${d.body.value.includes("PUBLISHED-WHILE-DRAFT-PENDING") ? "received" : "did NOT receive"} the edit that was published after it was started)`);
  const dp = await call("updateConfluenceContent", { contentId: id, snapshotToken: d.snapshotToken, edits: [{ name: "appendNodeToEnd", value: "<p>Published from the draft.</p>" }] });
  await new Promise((res) => setTimeout(res, 5000));
  const later = await call("getConfluenceContent", { content_id: id, detail: "full", draft: true });
  console.log(`       (5 s later the draft ${later.body.value.includes("PUBLISHED-WHILE-DRAFT-PENDING") ? "has received" : "still has NOT received"} it; its token ${later.snapshotToken === d.snapshotToken ? "is the same" : "changed"})`);
  ok("publishing the draft of published content is refused, nothing saved", dp.ok === false && dp.reason === "draft_publish_not_supported" && JSON.stringify(await adfOf(id)).includes("PUBLISHED-WHILE-DRAFT-PENDING") && !JSON.stringify(await adfOf(id)).includes("DRAFT-ONLY"), dp);

  console.log("\n== markdown create and replace on plain content ==");
  const md = await call("createConfluenceContent", { contentType: "page", title: `ACT e2e md ${stamp}`, draft: false, parent: { parentContentId: PARENT },
    body: { format: "markdown", value: "## Angle\n\nPress <Enter> and **bold**, `code`.\n\n- [ ] open\n- [x] done\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```js\nlet a = 1 < 2;\n```\n" } });
  ok("markdown page published", md.ok && md.content?.status === "current", md);
  r = await call("getConfluenceContent", { content_id: md.content.id, detail: "full" });
  ok("markdown became real content", r.body.value.includes("Press &lt;Enter&gt; and <strong>bold</strong>, <code>code</code>.") && r.body.value.includes('data-type="task-list"') &&
    r.body.value.includes("<table") && r.body.value.includes('<code class="language-javascript">let a = 1 &lt; 2;</code>'), r.body.value);
  x = await call("updateConfluenceContent", { contentId: md.content.id, snapshotToken: md.snapshot.token, body: { format: "markdown", value: "Replaced by **markdown**." } });
  ok("markdown replace on plain content is allowed, with the token the create returned", x.ok && x.snapshot?.token === "v:2", x);

  console.log("\n== a page this tool did not write: no ids stored yet ==");
  const raw = await c.request("POST", "/wiki/api/v2/pages", { body: { spaceId: made.content.spaceId, parentId: PARENT, status: "current", title: `ACT e2e raw ${stamp}`, body: { representation: "storage",
    value: '<h1>Raw</h1><p>first para</p><p>second para</p><table><tbody><tr><td><p>cell</p><table><tbody><tr><td>NESTED</td></tr></tbody></table></td></tr></tbody></table><ac:image><ri:url ri:value="https://example.com/i.png" /></ac:image><p>same</p><p>same</p><p>last para</p>' } } });
  const rawBefore = await adfOf(raw.id);
  ok("precondition: Confluence stored no ids on its paragraphs", rawBefore.content.filter((k: any) => k.type === "paragraph").every((k: any) => !k.attrs?.localId), rawBefore.content.map((k: any) => [k.type, k.attrs?.localId]));
  const r1 = await call("getConfluenceContent", { content_id: raw.id, detail: "full" });
  const h1 = r1.body.value as string;
  ok("read: no unconverted nodes, nested table and image shown", !r1.body.unconvertedNodes && h1.includes('data-extension-key="nested-table"') && /<figure data-local-id="[^"]+" data-type="media-single"/.test(h1), h1);
  const pid = (text: string) => idIn(h1, new RegExp(`<p data-local-id="([^"]+)">${text}</p>`))!;
  const fig = idIn(h1, /<figure data-local-id="([^"]+)"/)!, tbl = idIn(h1, /<table data-local-id="([^"]+)"/)!;
  const sames = [...h1.matchAll(/<p data-local-id="([^"]+)">same<\/p>/g)].map((m) => m[1]);
  ok("two paragraphs with the same text get two ids", sames.length === 2 && sames[0] !== sames[1], sames);
  const ed1 = await call("updateConfluenceContent", { contentId: raw.id, snapshotToken: r1.snapshotToken, edits: [{ name: "replaceNode", localId: pid("first para"), value: "<p>first para, edited</p>" }, { name: "insertNodeBefore", localId: pid("first para"), value: "<p>inserted above</p>" }] });
  ok("first edit of a page without ids", ed1.ok && ed1.snapshot?.token === "v:2", ed1);
  const ed2 = await call("updateConfluenceContent", { contentId: raw.id, snapshotToken: ed1.snapshot.token, edits: [
    { name: "replaceNode", localId: pid("last para"), value: "<p>last para, edited with an id of the first read</p>" }, { name: "insertNodeAfter", localId: pid("second para"), value: "<p>after second</p>" },
    { name: "replaceNode", localId: sames[1], value: "<p>the second of the two</p>" }, { name: "setAttrs", localId: fig, arguments: { attrs: { layout: "align-end" } } }] });
  ok("second edit with ids from the first read and the new token", ed2.ok && ed2.snapshot?.token === "v:3", ed2);
  const rawAfter = await adfOf(raw.id);
  const texts = rawAfter.content.map((k: any) => (k.type === "paragraph" || k.type === "heading" ? k.content?.[0]?.text : k.type === "mediaSingle" ? `media:${k.attrs?.layout}` : k.type));
  ok("each id still named the node it was read from", JSON.stringify(texts) === JSON.stringify(["Raw", "inserted above", "first para, edited", "second para", "after second", "table", "media:align-end", "same", "the second of the two", "last para, edited with an id of the first read"]), texts);
  const r3 = await call("getConfluenceContent", { content_id: raw.id, detail: "full" });
  ok("ids of untouched nodes are the same two versions later", r3.body.value.includes(`<p data-local-id="${pid("second para")}">second para</p>`) && r3.body.value.includes(`<table data-local-id="${tbl}"`) && r3.body.value.includes(`<p data-local-id="${sames[0]}">same</p>`), r3.body.value);
  // Confluence does not keep the id of an image figure, so after the figure itself was changed it has a new one.
  const fig3 = idIn(r3.body.value, /<figure data-local-id="([^"]+)"/)!;
  ok("a node whose id Confluence does not keep gets a new id once it was changed, and the old id names nothing", fig3 !== fig && !r3.body.value.includes(`"${fig}"`), [fig, fig3]);
  x = await call("updateConfluenceContent", { contentId: raw.id, snapshotToken: r3.snapshotToken, edits: [{ name: "setAttrs", localId: fig3, arguments: { attrs: { layuot: "center" } } }] });
  ok("a misspelt attribute name is refused, not saved as nothing", x.ok === false && x.reason === "validation_failed" && /layuot/.test(x.guidance), x);

  console.log("\n== comments ==");
  const fc = await exec("Write", "createConfluenceComment", { contentId: id, body: { format: "html", value: '<p>Please finish by <time datetime="2026-12-05">x</time> <span data-type="status" data-color="red">BLOCKED</span></p><ul data-type="task-list"><li data-type="task-item"><input type="checkbox"> Review</li></ul>' } });
  ok("footer comment created", fc.ok && fc.commentId, fc);
  const em = await exec("Write", "createConfluenceComment", { contentId: id, body: { format: "html", value: '<p><span data-type="emoji" data-shortname=":thumbsup:" data-emoji-id="1f44d" data-emoji-text="👍">👍</span></p>' } });
  const rep = await exec("Write", "createConfluenceComment", { parentCommentId: fc.commentId, body: { format: "markdown", value: "A **reply**." } });
  ok("reply created", rep.ok, rep);
  const ic = await exec("Write", "createConfluenceComment", { contentId: id, commentType: "inline", inlineSelection: { text: "Inserted after the Code heading" }, body: "<p>Inline note.</p>" });
  ok("inline comment anchored", ic.ok && ic.type === "inline", ic);
  let cs = await exec("Read", "listConfluenceComments", { "content-id": id });
  const first = cs.comments?.find((k: any) => k.id === fc.commentId);
  ok("comments list: date, status, task, emoji, reply, inline", !!first && /datetime="2026-12-05">December 5, 2026</.test(first.body.value) && first.body.value.includes(">BLOCKED<") &&
    first.body.value.includes('<input type="checkbox"> Review') && first.replies?.[0]?.body.value.includes("<strong>reply</strong>") &&
    cs.comments.find((k: any) => k.id === em.commentId)?.body.value.includes("👍") && cs.comments.find((k: any) => k.id === ic.commentId)?.highlighted === "Inserted after the Code heading", cs);
  cs = await exec("Read", "listConfluenceComments", { "content-id": id, "comment-type": "footer", "body-format": "markdown" });
  ok("comments as markdown flag the loss and keep the text", cs.comments?.[0]?.body.lossyConversion === true && cs.comments[0].body.value.includes("December 5, 2026") && cs.comments[0].body.value.includes("BLOCKED"), cs.comments?.[0]);
  const uc = await exec("Write", "updateConfluenceComment", { commentId: fc.commentId, body: { format: "html", value: "<p>Updated comment.</p>" } });
  ok("comment updated", uc.ok && uc.version === 2, uc);
  const rs = await exec("Write", "updateConfluenceCommentResolution", { commentId: ic.commentId, resolved: true });
  ok("inline comment resolved", rs.ok && rs.resolutionStatus === "resolved", rs);
  const one = await exec("Read", "getConfluenceComment", { commentId: fc.commentId, "include-replies": true });
  ok("one comment read with its reply", one.id === fc.commentId && one.replies?.length === 1 && one.body.value.includes("Updated comment."), one);
  const gc = await call("getConfluenceContent", { content_id: fc.commentId });
  ok("getConfluenceContent reads a comment by id", gc.type === "footer" && gc.body?.value.includes("Updated comment."), gc);
  const afterComment = await call("getConfluenceContent", { content_id: id, detail: "full" });
  ok("inline comment shows as an annotation span", afterComment.body.value.includes('class="annotation"'), afterComment.body.value.match(/<p[^>]*>Inserted[^\n]*/)?.[0]);

  console.log("\n== tree, versions, labels, attachments, tasks ==");
  let o = await exec("Read", "getConfluenceContentDescendants", { contentId: PARENT, limit: 250 });
  ok("descendants list the new page", o.results?.some((k: any) => k.id === id), o);
  o = await exec("Read", "getConfluenceContentAncestors", { contentId: id });
  ok("ancestors end at the parent, with titles", o.ancestors?.at(-1)?.id === PARENT && !!o.ancestors.at(-1).title, o);
  o = await exec("Read", "listConfluenceContentVersions", { contentId: id });
  ok("versions listed newest first", o.versions?.[0]?.number === o.currentVersion && o.versions.some((v: any) => v.message === "e2e edits"), o);
  o = await exec("Read", "getConfluenceContentVersion", { contentId: id, versionNumber: 1, content_format: "html" });
  ok("old version read", o.version?.number === 1 && o.body?.value.includes("WARNING-PANEL: do not deploy on Friday"), o);
  o = await exec("Write", "restoreConfluenceContentVersion", { contentId: id, versionNumber: 2 });
  ok("version restored as a new version", o.ok && o.version > 5, o);
  o = await exec("Write", "addLabelsToConfluenceContent", { contentId: id, labels: ["act-e2e", "clone"] });
  ok("labels added", o.ok && o.labels?.includes("act-e2e") && o.labels.includes("clone"), o);
  o = await exec("Destructive", "removeLabelFromConfluenceContent", { contentId: id, label: "clone" });
  ok("label removed", o.ok && !o.labels?.includes("clone"), o);
  const dir = mkdtempSync(join(tmpdir(), "act-"));
  const png = join(dir, "pixel.png");
  writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  const up = await exec("Write", "createConfluenceAttachment", { contentId: id, localFilePath: png });
  ok("attachment uploaded with fileId and collection", up.ok && !!up.fileId && up.collection === `contentId-${id}`, up);
  r = await call("getConfluenceContent", { content_id: id, detail: "full" });
  const img = await call("updateConfluenceContent", { contentId: id, snapshotToken: r.snapshotToken, edits: [{ name: "appendNodeToEnd",
    value: `<figure data-type="media-single" data-layout="center"><div data-type="media" data-media-type="file" data-id="${up.fileId}" data-collection="${up.collection}"></div></figure>` }] });
  ok("image placed on the page", img.ok, img);
  r = await call("getConfluenceContent", { content_id: id, detail: "full" });
  ok("image reads back as a media figure", r.body.value.includes(`data-id="${up.fileId}"`) && !r.body.unconvertedNodes, r.body.value.slice(-600));
  o = await exec("Read", "listConfluenceAttachments", { contentId: id });
  ok("attachments listed", o.attachments?.[0]?.title === "pixel.png" && o.attachments[0].fileId === up.fileId, o);
  o = await exec("Read", "listConfluenceTasks", { "page-id": id });
  ok("tasks listed with their text", o.results?.some((t: any) => t.text.includes("second task")), o);
  const open = o.results.find((t: any) => t.status === "incomplete") ?? o.results[0];
  const done = await exec("Write", "completeConfluenceTask", { taskId: open.id });
  ok("task completed", done.ok && done.status === "complete", done);
  const undone = await exec("Destructive", "reopenConfluenceTask", { taskId: open.id });
  ok("task reopened", undone.ok && undone.status === "incomplete", undone);
  o = await exec("Write", "copyConfluenceContent", { contentId: id, title: `ACT e2e copy ${stamp}` });
  ok("page copied", o.ok && o.id && o.title === `ACT e2e copy ${stamp}`, o);
  const moved = await exec("Write", "moveConfluenceContent", { id: o.id, position: "append", targetId: id });
  ok("copy moved under the page", moved.ok && moved.parentId === id, moved);
  o = await exec("Read", "listConfluenceSpaces", {});
  ok("spaces listed", o.results?.length > 0 && !!o.results[0].key, o);
  const sp = await exec("Read", "getConfluenceSpace", { spaceIdOrKey: o.results[0].key });
  ok("space read by key", sp.id === o.results[0].id, sp);
  o = await exec("Read", "listConfluenceContent", { type: "page", spaceId: made.content.spaceId, title: `ACT e2e clone ${stamp}` });
  ok("content listed by title", o.results?.some((k: any) => k.id === id), o);

  console.log("\n== other content types ==");
  for (const [contentType, body] of [["folder", undefined], ["whiteboard", undefined], ["database", undefined], ["embed", { format: "url", value: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }],
    ["live_doc", { format: "html", value: "<p>live</p>" }], ["blogpost", { format: "html", value: "<p>blog</p>" }]] as const) {
    const m = await call("createConfluenceContent", { contentType, title: `ACT e2e ${contentType} ${stamp}`, parent: { parentContentId: PARENT }, ...(body ? { body } : {}) });
    if (contentType === "blogpost" && /Could not create content with type blogpost/.test(m.guidance ?? "")) { console.log("  (this space does not take blog posts: skipped)"); continue; }
    ok(`create ${contentType}`, m.ok && !!m.content?.id, m);
    if (m.ok) { const g = await call("getConfluenceContent", { content_id: m.content.id }); ok(`read ${contentType}`, !!g.id && !g.thrown, g); }
  }

  const drafts = await call("createConfluenceContent", { contentType: "page", title: `ACT e2e draft-only ${stamp}`, parent: { parentContentId: PARENT }, body: "<p>stays a draft</p>" });
  o = await exec("Read", "listConfluenceContent", { type: "page", spaceId: made.content.spaceId, status: "draft", title: `ACT e2e draft-only ${stamp}` });
  ok("my drafts are listed", drafts.ok && o.results?.some((k: any) => k.id === drafts.content.id), o);
  o = await exec("Read", "listConfluenceContent", { type: "folder", spaceId: made.content.spaceId });
  ok("folders of a space are listed (the newest may not be indexed yet)", o.results?.length > 0 && o.results.every((k: any) => k.type === "folder" && !!k.id), o);

  console.log("\n== search, discover, system ==");
  for (let k = 0; k < 8; k++) { // the search index follows a save with a delay
    o = await call("searchConfluence", { cql: `id = ${id}` });
    if (o.results?.length) break;
    await new Promise((res) => setTimeout(res, 3000));
  }
  ok("search finds the page with an excerpt", o.results?.[0]?.id === id && typeof o.results[0].excerpt === "string", o);
  o = await call("discover", { query: "reply to a confluence comment" });
  ok("discover finds createConfluenceComment", o.results?.some((k: any) => k.name === "createConfluenceComment" && k.executeTool === "executeWrite"), o.results?.map((k: any) => k.name));
  o = await call("executeRead", { name: "createConfluenceComment", inputs: {} });
  ok("a write operation cannot run through executeRead", o.thrown && /executeWrite/.test(o.error), o);
  o = await exec("Read", "getContentFormatGuide", { toolName: "updateConfluencePage" });
  ok("format guide served", typeof o.body === "string" && o.body.includes("replaceNode"), o);
  o = await call("atlassianUserInfo", {});
  ok("current user", !!o.accountId, o);
  o = await call("getAccessibleAtlassianResources", {});
  ok("site with cloudId", o[0]?.url === site && !!o[0].id, o);
  o = await exec("Read", "resolveLegacyLink", { url: `${site}/wiki/spaces/X/pages/${id}/t` });
  ok("link resolved", o.contentId === id, o);
  return id;
}

async function jira() {
  console.log("\n== jira ==");
  // Creating and transitioning an issue only happens in a project that was named for it.
  const project = process.env.E2E_JIRA_PROJECT;
  if (!project) { console.log("  (set E2E_JIRA_PROJECT to a project key to run the Jira part: it creates one issue there)"); return; }
  const projects = await exec("Read", "listJiraProjects", { query: project });
  ok("project found", projects.projects?.some((k: any) => k.key === project), projects);
  const types = await exec("Read", "listJiraProjectIssueTypesMetadata", { projectIdOrKey: project });
  const type = types.issueTypes?.find((t: any) => !t.subtask && /task/i.test(t.name)) ?? types.issueTypes?.find((t: any) => !t.subtask);
  ok("project and issue types listed", !!type, types);
  const meta = await exec("Read", "getJiraIssueTypeMetaWithFields", { projectIdOrKey: project, issueTypeId: type.id });
  ok("fields of the issue type listed", meta.fields?.some((k: any) => k.id === "summary" && k.required), meta);
  const assignable = await exec("Read", "listJiraIssueAssignableUsers", { project });
  ok("assignable users listed", assignable.users?.length > 0, assignable);
  const me = await call("atlassianUserInfo", {});
  const made = await call("createJiraIssue", { projectKey: project, issueType: type.name, summary: `ACT e2e ${stamp}`, labels: ["act-e2e"],
    description: `<p>Press &lt;Enter&gt;. Owner <span data-type="mention" data-user-id="${me.accountId}">@me</span> state <span data-type="status" data-color="green">OK</span></p><div data-type="panel-info"><p>panel text</p></div><table><tbody><tr><td><p>a</p></td><td><p>b</p></td></tr></tbody></table>` });
  ok("issue created", made.ok && made.key, made);
  const key = made.key;
  let g = await call("getJiraIssue", { issueIdOrKey: `${site}/browse/${key}` });
  ok("issue read with html description", g.key === key && g.description?.format === "html" && g.description.value.includes('data-type="mention"') && g.description.value.includes('data-type="panel-info"') &&
    g.description.value.includes("Press &lt;Enter&gt;.") && g.commentCount === 0, g);
  let e = await call("editJiraIssue", { issueIdOrKey: key, fields: { description: g.description.value.replace("panel text", "panel text CHANGED"), labels: ["act-e2e", "edited"] } });
  ok("issue edited with its own html", e.ok, e);
  g = await call("getJiraIssue", { issueIdOrKey: key, responseContentFormat: "markdown" });
  ok("edit kept the mention; markdown read flags loss", g.labels?.includes("edited") && g.description.value.includes("panel text CHANGED") && g.description.lossyConversion === true && g.description.lostFeatures.includes("mention"), g.description);
  e = await call("editJiraIssue", { issueIdOrKey: key, fields: { "No Such Field": 1 } });
  ok("unknown field is an error, not skipped", e.thrown && /Unknown Jira field/.test(e.error), e);
  const cm = await call("addOrEditJiraIssueComment", { issueIdOrKey: key, commentBody: "First **comment** with `code`.", contentFormat: "markdown" });
  ok("comment added", cm.ok && cm.commentId, cm);
  const cm2 = await call("addOrEditJiraIssueComment", { issueIdOrKey: key, commentId: cm.commentId, commentBody: '<p>Edited <span data-type="status" data-color="red">LATE</span></p>' });
  ok("comment edited", cm2.ok, cm2);
  const cl = await call("listJiraIssueComments", { issueIdOrKey: key });
  ok("comments listed as html", cl.total === 1 && cl.isLast && cl.comments[0].body.value.includes(">LATE<"), cl);
  const tr = await exec("Read", "listJiraIssueTransitions", { issueIdOrKey: key });
  ok("transitions listed", tr.transitions?.length > 0, tr);
  const moved = await call("transitionJiraIssue", { issueIdOrKey: key, transitionName: tr.transitions[0].name });
  ok("issue transitioned", moved.ok && !!moved.status, moved);
  const s = await call("searchJiraIssuesUsingJql", { jql: `project = ${project} AND labels = "act-e2e" ORDER BY created DESC`, fields: ["description"], maxResults: 5 });
  ok("search returns the issue with its description", s.issues?.some((k: any) => k.key === key && k.description?.format === "html"), s);
  const u = await exec("Read", "lookupJiraAccountId", { query: me.displayName });
  ok("user looked up", u.users?.some((k: any) => k.accountId === me.accountId), u);
  const f = await exec("Read", "listJiraFields", { query: "summary" });
  ok("fields listed", f.fields?.some((k: any) => k.id === "summary"), f);
}

(async () => {
  await confluence();
  await jira();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
