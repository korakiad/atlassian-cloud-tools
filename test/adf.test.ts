// The one property the design rests on: content survives. A document read as HTML converts back to the same document,
// whatever it holds (also node types, marks and attributes this code has never heard of), and an edit changes only the node it names.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "fs";
import { applyEdits, EditError } from "../src/core/adf/edits";
import { htmlToAdf } from "../src/core/adf/fromHtml";
import { ensureIds } from "../src/core/adf/ids";
import { adfToMarkdown, lostInMarkdown, markdownToAdf } from "../src/core/adf/markdown";
import { canon, type AdfNode } from "../src/core/adf/schema";
import { outline, summary } from "../src/core/adf/text";
import { adfToHtml } from "../src/core/adf/toHtml";
import { parseBody, renderBody, BodyError } from "../src/core/adf/body";

let n = 0;
function test(name: string, fn: () => void) { try { fn(); n++; } catch (e) { console.error(`FAIL ${name}`); throw e; } }
const doc = (...content: AdfNode[]): AdfNode => ({ type: "doc", version: 1, content });
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const t = (text: string, marks?: any[]): AdfNode => ({ type: "text", text, ...(marks ? { marks } : {}) });
const back = (d: AdfNode) => { const r = htmlToAdf(adfToHtml(d).html); assert.deepEqual(r.errors, []); return doc(...r.nodes); };
const roundTrips = (d: AdfNode, message?: string) => assert.deepEqual(canon(back(d)), canon(d), message);
const find = (d: AdfNode, id: string): AdfNode | undefined => { let hit: AdfNode | undefined; const w = (x: AdfNode) => { if (x.attrs?.localId === id) hit = x; (x.content ?? []).forEach(w); }; w(d); return hit; };

// ---------- pages saved from a real site ----------
const fixtures = readdirSync("test/fixtures").filter((f) => f.endsWith(".adf.json"));
assert.ok(fixtures.length >= 7);
for (const f of fixtures) {
  test(`fixture ${f} converts back to itself`, () => {
    const d = JSON.parse(readFileSync(`test/fixtures/${f}`, "utf8"));
    roundTrips(d);
    const withIds = structuredClone(d);
    const ids = ensureIds(withIds);
    const out = adfToHtml(withIds, { ids: ids.virtual, verify: true });
    assert.deepEqual(out.raw, [], "no node had to be sent as raw JSON");
    assert.ok(!out.html.includes('data-type="adf-node"'));
    const r = htmlToAdf(out.html);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(canon(doc(...r.nodes)), canon(doc(...withIds.content)));
  });
}

// ---------- content nobody planned for ----------
const STRANGE = doc(
  { type: "fooBar", attrs: { x: 1, localId: "keep-me" }, content: [p(t("inside an unknown block"))] },
  p(t("before "), { type: "fooInline", attrs: { y: [1, 2] } }, t(" after"), t(" marked", [{ type: "fooMark", attrs: { a: 1 } }, { type: "strong" }])),
  { type: "paragraph", attrs: { localId: "p-odd", fooAttr: { deep: true } }, content: [t("unknown attribute")] },
  { type: "heading", attrs: { level: 9 }, content: [t("impossible level")] },
  { type: "table", attrs: { layout: "default" }, content: [{ type: "tableRow", content: [
    { type: "tableCell", attrs: { colspan: "2", rowspan: 1, colwidth: [120, 240], background: "#DEEBFF" }, content: [p(t("string colspan"))] },
    { type: "tableHeader", attrs: {}, content: [p()] }] }] },
  p({ type: "date", attrs: { timestamp: "1796428800001" } }, { type: "date", attrs: { timestamp: "not-a-number" } }, { type: "status", attrs: { text: "", color: "weird", localId: "" } }),
  p(t("  leading and trailing  "), { type: "hardBreak", attrs: { text: "\n" } }, t("line\nbreak\tand tab")),
  p(t("a", [{ type: "em" }, { type: "strong" }]), t("b", [{ type: "strong" }, { type: "em" }]), t("c", [{ type: "textColor", attrs: { color: "red; x" } }]), t("d", [{ type: "link", attrs: { href: "https://e.x/?a=1&b=\"2\"", title: "T", id: "9" } }])),
  { type: "paragraph", marks: [{ type: "alignment", attrs: { align: "justify" } }, { type: "indentation", attrs: { level: 2 } }], content: [t("two block marks")] },
  { type: "codeBlock", attrs: { language: "c++ 20", uniqueId: "u1" }, content: [t("  <b>&amp;</b>\n\tx\r\n")] },
  { type: "codeBlock", content: [t("marked", [{ type: "strong" }])] },
  { type: "taskList", attrs: { localId: "tl" }, content: [{ type: "taskList", attrs: { localId: "nested-first" }, content: [{ type: "taskItem", attrs: { localId: "a", state: "DONE" }, content: [t(" space first")] }] },
    { type: "taskItem", attrs: { localId: "b" }, content: [] }, { type: "blockTaskItem", attrs: { localId: "c", state: "WEIRD" }, content: [p(t("block"))] }] },
  { type: "panel", attrs: { panelType: "custom type!", panelColor: "#fff" }, content: [p(t("panel"))] },
  { type: "expand", attrs: { title: "" }, content: [p(t("empty title"))] },
  { type: "expand", content: [p(t("no title"))] },
  { type: "mediaSingle", attrs: { layout: "center" }, marks: [{ type: "link", attrs: { href: "https://e.x" } }], content: [
    { type: "media", attrs: { type: "external", url: "https://e.x/i.png", alt: "a \"quoted\" alt", width: 10, height: 20 } }, { type: "caption", content: [t("cap")] }] },
  { type: "mediaGroup", content: [{ type: "media", attrs: { type: "file", id: "m1", collection: "", __fileName: "x.pdf" }, marks: [{ type: "border", attrs: { size: 1 } }] }] },
  { type: "extension", attrs: { extensionType: "t", extensionKey: "k", parameters: { "it's": "a 'quote' and \"double\"" }, text: "", localId: "ext" } },
  { type: "layoutSection", content: [{ type: "layoutColumn", attrs: { width: 40 }, content: [p(t("L"))] }, { type: "layoutColumn", attrs: { width: 60 }, content: [p(t("R"))] }] },
  { type: "blockCard", attrs: { data: { "@type": "Document" } } }, { type: "embedCard", attrs: { url: "https://e.x/v", layout: "wide", width: 80 } },
  p({ type: "inlineCard", attrs: { url: "https://e.x/c" }, marks: [{ type: "annotation", attrs: { id: "an1", annotationType: "inlineComment" } }] }, { type: "mention", attrs: { id: "acc", text: "" } }, { type: "emoji", attrs: { shortName: ":x:" } }),
  { type: "rule" }, { type: "paragraph", attrs: {}, content: [] },
);

test("node types, marks and attributes this code does not know survive a read", () => roundTrips(STRANGE));
test("with verify, anything that would not convert back is sent as raw JSON instead", () => {
  // A table cell with no content cannot be written as HTML and read back the same (an empty <td> gets a paragraph).
  const d = doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [] }] }] }, p(t("fine")));
  const out = adfToHtml(d, { verify: true });
  assert.equal(out.raw.length, 1);
  assert.equal(out.raw[0].type, "table");
  assert.deepEqual(canon(doc(...htmlToAdf(out.html).nodes)), canon(d));
  // Of the strange document only two nodes have no HTML form at all: the unknown block, and a code block whose text carries a mark.
  assert.deepEqual(adfToHtml(STRANGE, { verify: true }).raw.map((r) => r.type), ["fooBar", "codeBlock"]);
});
test("unknown content survives an edit somewhere else, untouched", () => {
  const d = structuredClone(STRANGE);
  const ids = ensureIds(d);
  const before = structuredClone(d);
  const target = [...ids.byId].find(([, node]) => node.content?.[0]?.text === "unknown attribute")![0];
  assert.equal(target, "p-odd");
  applyEdits(d, [{ name: "replaceNode", localId: "p-odd", value: "<p>replaced</p>" }, { name: "appendNodeToEnd", value: "<p>end</p>" }]);
  assert.equal(d.content!.length, before.content!.length + 1);
  before.content!.forEach((node, k) => { if (k !== 2) assert.deepEqual(d.content![k], node, `node ${k} (${node.type}) is the same object content`); });
  assert.equal(find(d, "p-odd")?.content?.[0]?.text, "replaced");
  assert.equal(find(d, "keep-me")?.type, "fooBar");
});

// ---------- ids ----------
test("ids: the same document gives the same ids; an id never moves to a neighbour", () => {
  const make = () => doc(p(t("same")), p(t("same")), p(t("other")), { type: "bulletList", content: [{ type: "listItem", content: [p(t("same"))] }] });
  const a = make(), b = make();
  ensureIds(a); ensureIds(b);
  assert.deepEqual(a, b);
  const all = new Set<string>();
  const walk = (x: AdfNode) => { if (x.attrs?.localId) { assert.ok(!all.has(x.attrs.localId), "ids are unique"); all.add(x.attrs.localId); } (x.content ?? []).forEach(walk); };
  walk(a);
  assert.equal(all.size, 6);
  const c = make();
  c.content!.unshift({ type: "heading", attrs: { level: 1 }, content: [t("new on top")] });
  ensureIds(c);
  assert.equal(c.content![3].attrs!.localId, a.content![2].attrs!.localId, "inserting above does not change the id of a node below");
});
test("ids: a stored id is kept; an empty or repeated one is replaced", () => {
  const d = doc({ type: "paragraph", attrs: { localId: "x" }, content: [t("1")] }, { type: "paragraph", attrs: { localId: "x" }, content: [t("2")] }, { type: "taskList", attrs: { localId: "" }, content: [] });
  const ids = ensureIds(d);
  assert.equal(d.content![0].attrs!.localId, "x");
  assert.notEqual(d.content![1].attrs!.localId, "x");
  assert.match(d.content![2].attrs!.localId, /^[0-9a-f]{12}$/);
  assert.equal(ids.byId.get("x"), d.content![0]);
});
test("ids: a line break and a media file get none; an unknown node is left alone", () => {
  const d = doc(p(t("a"), { type: "hardBreak" }), { type: "fooBar", content: [p(t("x"))] }, { type: "mediaGroup", content: [{ type: "media", attrs: { type: "file", id: "m" } }] });
  const ids = ensureIds(d);
  assert.equal(d.content![0].content![1].attrs, undefined);
  assert.equal(d.content![1].attrs, undefined);
  assert.equal(d.content![2].attrs, undefined, "a media group has an id for this read only, not in the document");
  assert.ok(ids.virtual.get(d.content![2]));
  assert.match(adfToHtml(d, { ids: ids.virtual }).html, /<div data-local-id="[0-9a-f]{12}" data-type="media-group">/);
});

// ---------- reading HTML an agent writes ----------
const parse = (html: string, parent = "doc") => htmlToAdf(html, parent);
test("layout of the HTML source is not content; text is", () => {
  const r = parse("<h2>Title</h2>\n\n  <p>\n    one\n    two <strong>three</strong>\n  </p>\n<ul>\n  <li>item</li>\n  <li><p>para</p>\n    <ul><li>deep</li></ul>\n  </li>\n</ul>\n");
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.nodes[1], p(t("one two "), t("three", [{ type: "strong" }])));
  assert.deepEqual(r.nodes[2].content![0], { type: "listItem", content: [p(t("item"))] });
  assert.equal(r.nodes[2].content![1].content![1].type, "bulletList");
  assert.deepEqual(parse("<p>a &lt;b&gt; &amp; c&#10;d</p>").nodes, [p(t("a <b> & c\nd"))]);
  assert.deepEqual(parse("bare text <em>here</em>\n<p>then a paragraph</p>").nodes, [p(t("bare text "), t("here", [{ type: "em" }])), p(t("then a paragraph"))]);
});
test("what the parser does not know is an error that names it; nothing is dropped silently", () => {
  for (const [html, word] of [['<p>x <font color="red">y</font></p>', "<font>"], ['<p class="lead">x</p>', "class"], ["<div><p>x</p></div>", "<div> without data-type"],
    ['<p style="font-weight: bold">x</p>', "font-weight"], ['<span data-type="status" data-foo="1">x</span>', "data-foo"], ["<p>a<script>x</script></p>", "<script>"],
    ['<ac:structured-macro ac:name="toc"></ac:structured-macro>', "ac:structured-macro"], ["<pre><code>a <b>c</b></code></pre>", "plain text only"],
    ['<p><img src="https://e.x/i.png"> inline</p>', "image cannot sit inside"], ['<table><tr><p>x</p></tr></table>', "<td> or <th>"], ['<time>tomorrow</time>', "datetime"],
    ['<p><span data-type="mention">@x</span></p>', "data-user-id"], ['<td colspan="two">x</td>', "Invalid value"]] as const) {
    const r = parse(html, html.startsWith("<td") ? "tableRow" : "doc");
    assert.ok(r.errors.length > 0 && r.errors.join(" ").includes(word), `${html} → ${JSON.stringify(r.errors)}`);
  }
});
test("the HTML of the guide gives the nodes it promises", () => {
  const r = parse('<p>Due <time datetime="2026-03-15">March 15, 2026</time> <span data-type="status" data-color="green">Done</span> <span data-type="mention" data-user-id="acc1">@Ann</span> <a href="https://e.x" data-card-appearance="inline"></a> <b>b</b><i>i</i><del>d</del></p>' +
    '<ul data-type="task-list"><li data-type="task-item"><input type="checkbox" checked> Done</li><li data-type="task-item"><input type="checkbox"> Open<ul data-type="task-list"><li data-type="task-item"><input type="checkbox"> Child</li></ul></li></ul>' +
    '<section data-type="layout-two-left-sidebar"><div data-type="column"><p>L</p></div><div data-type="column"><p>R</p></div></section>' +
    '<details><summary>Title</summary><p>Hidden</p></details><table><tr><td><details><summary>In cell</summary></details></td><th></th></tr></table>' +
    '<img src="https://e.x/i.png" alt="pic"><a href="https://e.x/v" data-card-appearance="embed"></a><div data-type="panel-info"></div>');
  assert.deepEqual(r.errors, []);
  const [para, tasks, layout, expand, table, image, embed, panel] = r.nodes;
  assert.deepEqual(para.content!.filter((x) => x.type !== "text").map((x) => [x.type, x.attrs]), [["date", { timestamp: "1773532800000" }], ["status", { color: "green", text: "Done" }], ["mention", { id: "acc1", text: "@Ann" }], ["inlineCard", { url: "https://e.x" }]]);
  assert.deepEqual(para.content!.filter((x) => x.marks).map((x) => x.marks![0].type), ["strong", "em", "strike"]);
  assert.deepEqual(tasks.content!.map((x) => [x.type, x.attrs?.state, x.content?.[0]?.text]), [["taskItem", "DONE", "Done"], ["taskItem", "TODO", "Open"], ["taskList", undefined, undefined]]);
  assert.deepEqual(layout.content!.map((x) => x.attrs!.width), [33.33, 66.66]);
  assert.deepEqual([expand.type, expand.attrs, table.content![0].content![0].content![0].type, table.content![0].content![1].content], ["expand", { title: "Title" }, "nestedExpand", [{ type: "paragraph" }]]);
  assert.deepEqual(image, { type: "mediaSingle", attrs: { layout: "center" }, content: [{ type: "media", attrs: { type: "external", url: "https://e.x/i.png", alt: "pic" } }] });
  assert.deepEqual([embed, panel], [{ type: "embedCard", attrs: { url: "https://e.x/v", layout: "center" } }, { type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph" }] }]);
});
test("a fragment is read as what fits its parent", () => {
  assert.deepEqual(parse("just <em>text</em>", "paragraph").nodes, [t("just "), t("text", [{ type: "em" }])]);
  assert.equal(parse("<li>x</li><li>y</li>", "bulletList").nodes.length, 2);
  assert.equal(parse('<li data-type="task-item"><input type="checkbox"> t</li>', "taskList").nodes[0].type, "taskItem");
  assert.equal(parse("<tr><td>a</td></tr>", "table").nodes[0].type, "tableRow");
  assert.equal(parse("<td>a</td><th>b</th>", "tableRow").nodes[1].type, "tableHeader");
  assert.ok(parse("<p>x</p>", "taskList").errors.length > 0);
  assert.ok(parse("<p>x</p>", "table").errors.length > 0);
});

// ---------- edits ----------
const PAGE = () => { const d = doc({ type: "heading", attrs: { level: 1, localId: "h" }, content: [t("Title")] }, { type: "paragraph", attrs: { localId: "a" }, content: [t("A")] },
  { type: "bulletList", attrs: { localId: "ul" }, content: [{ type: "listItem", attrs: { localId: "li1" }, content: [{ type: "paragraph", attrs: { localId: "lp1" }, content: [t("one")] }] }] },
  { type: "paragraph", attrs: { localId: "z" }, content: [t("Z")] }); return d; };
const order = (d: AdfNode) => d.content!.map((x) => x.attrs?.localId);
test("each edit does what its name says", () => {
  let d = PAGE();
  applyEdits(d, [{ name: "replaceNode", localId: "a", value: "<p>A2</p>" }]);
  assert.equal(find(d, "a")?.content?.[0]?.text, "A2", "one node replaced by one of its kind keeps its id");
  applyEdits(d, [{ name: "replaceNode", localId: "a", value: "<h2>now a heading</h2><p>and more</p>" }]);
  assert.equal(find(d, "a"), undefined);
  assert.deepEqual(d.content!.map((x) => x.type), ["heading", "heading", "paragraph", "bulletList", "paragraph"]);
  d = PAGE();
  applyEdits(d, [{ name: "insertNodeBefore", localId: "h", value: "<p>top</p>" }, { name: "insertNodeAfter", localId: "li1", value: "<li>two</li>" }, { name: "appendNodeToEnd", value: "<hr>" },
    { name: "appendNodeToEnd", localId: "ul", value: "<li>three</li>" }, { name: "moveNode", localId: "z", arguments: { targetLocalId: "h", position: "after" } },
    { name: "setAttrs", localId: "h", arguments: { attrs: { level: 3 } } }, { name: "deleteNode", localId: "lp1" }, { name: "removeNodes", arguments: { localIds: ["a"] } }]);
  assert.deepEqual(d.content!.map((x) => x.type), ["paragraph", "heading", "paragraph", "bulletList", "rule"]);
  assert.equal(order(d)[2], "z");
  assert.equal(find(d, "h")!.attrs!.level, 3);
  assert.equal(find(d, "ul")!.content!.length, 3);
  assert.equal(find(d, "a"), undefined);
  d = PAGE();
  applyEdits(d, [{ name: "moveNode", localId: "z", arguments: { targetLocalId: "a", position: 0 } }]);
  assert.deepEqual(order(d), ["h", "a", "z", "ul"]);
});
test("an edit that cannot be applied changes nothing the caller would save", () => {
  const cases: Array<[any[], string]> = [
    [[{ name: "deleteNode", localId: "nope" }], "granular_edit_unresolved"], [[{ name: "deleteNode", localId: "a" }, { name: "replaceNode", localId: "a", value: "<p>x</p>" }], "granular_edit_unresolved"],
    [[{ name: "bogus", localId: "a" }], "validation_failed"], [[{ name: "replaceNode", localId: "a", value: "<blink>x</blink>" }], "validation_failed"],
    [[{ name: "replaceNode", localId: "a" }], "validation_failed"], [[{ name: "replaceNode", localId: "a", value: "  " }], "validation_failed"],
    [[{ name: "replaceNode", localId: "li1", value: "<p>not an item</p>" }], "validation_failed"], [[{ name: "moveNode", localId: "ul", arguments: { targetLocalId: "lp1" } }], "validation_failed"],
    [[{ name: "moveNode", localId: "a", arguments: { targetLocalId: "z", position: "sideways" } }], "validation_failed"], [[{ name: "setAttrs", localId: "a", arguments: { attrs: { localId: "x" } } }], "validation_failed"],
    [[{ name: "removeNodes" }], "validation_failed"], [[], "validation_failed"], [[{ name: "setAttrs", localId: "h", arguments: { attrs: { lvl: 2 } } }], "validation_failed"],
  ];
  for (const [edits, reason] of cases) assert.throws(() => applyEdits(PAGE(), edits), (e: any) => e instanceof EditError && e.reason === reason, JSON.stringify(edits));
});
test("a new node cannot take the id of a node that stays", () => {
  const d = PAGE();
  applyEdits(d, [{ name: "insertNodeBefore", localId: "a", value: '<p data-local-id="z">copy of z</p><p data-local-id="fresh1">mine</p>' }]);
  assert.equal(find(d, "z")?.content?.[0]?.text, "Z", "the id still names the original node");
  assert.equal(find(d, "fresh1")?.content?.[0]?.text, "mine", "an id that is free is kept, so a later edit can name the new node");
  applyEdits(d, [{ name: "replaceNode", localId: "fresh1", value: '<p data-local-id="fresh1">mine, again</p>' }]);
  assert.equal(find(d, "fresh1")?.content?.[0]?.text, "mine, again");
});
test("a later edit can name a node an earlier edit made", () => {
  const d = PAGE();
  applyEdits(d, [{ name: "appendNodeToEnd", value: '<ul data-local-id="newlist"><li>x</li></ul>' }, { name: "appendNodeToEnd", localId: "newlist", value: "<li>y</li>" }]);
  assert.equal(find(d, "newlist")!.content!.length, 2);
});

// ---------- text, markdown, bodies ----------
test("summary and outline read what a person reads", () => {
  const d = JSON.parse(readFileSync("test/fixtures/editor-form.adf.json", "utf8"));
  const s = summary(d);
  assert.equal(s.excerpt, "Decisions Please finish by December 5, 2026 👍 state BLOCKED cc @Test User END Review the numbers Send the file We go with option B WARNING-PANEL: do not deploy on Friday Team’s plan – next → steps after");
  assert.equal(s.sectionCount, 2);
  const rich = JSON.parse(readFileSync("test/fixtures/rich-read.adf.json", "utf8"));
  assert.deepEqual(outline(rich).map((h) => `${h.level} ${h.text}`).slice(0, 4), ["1 Plan – Q4 “scope” & team’s café", "2 Release BLOCKED", "2 Cell heading", "2 Panel"]);
});
test("markdown says what it cannot carry, and plain content loses nothing", () => {
  const d = JSON.parse(readFileSync("test/fixtures/editor-form.adf.json", "utf8"));
  const m = adfToMarkdown(d);
  assert.deepEqual(m.lostFeatures, ["date", "decisionItem", "decisionList", "emoji", "mention", "panel", "status"]);
  assert.match(m.markdown, /Please finish by December 5, 2026 👍 state BLOCKED cc @Test User END/);
  assert.match(m.markdown, /- \[ \] Review the numbers\n- \[x\] Send the file/);
  assert.deepEqual(lostInMarkdown(doc(p(t("x", [{ type: "strong" }])), { type: "codeBlock", content: [t("c")] })), []);
  assert.deepEqual(lostInMarkdown(doc({ type: "somethingNew" })), ["somethingNew"], "a kind nobody listed counts as lost");
});
test("markdown in: HTML inside it is text, tasks and tables are real", () => {
  const r = markdownToAdf("Press <Enter> & go to <your-manager>.\n\n- [ ] open\n- [x] done\n\n| A | B |\n|---|:-:|\n| 1 | 2 |\n\n```py\nx = 1 < 2\n```\n\n![alt](https://e.x/i.png)\n\n~~gone~~ [l](https://e.x/?a=1&b=2 \"T\")");
  assert.deepEqual(r.errors, []);
  assert.equal(r.nodes[0].content![0].text, "Press <Enter> & go to <your-manager>.");
  assert.deepEqual(r.nodes[1].content!.map((x) => x.attrs?.state), ["TODO", "DONE"]);
  assert.equal(r.nodes[2].type, "table");
  assert.deepEqual(r.nodes[2].content![1].content![1].content![0].marks, [{ type: "alignment", attrs: { align: "center" } }]);
  assert.deepEqual(r.nodes[3], { type: "codeBlock", attrs: { language: "py" }, content: [t("x = 1 < 2")] });
  assert.equal(r.nodes[4].type, "mediaSingle");
  assert.deepEqual(r.nodes[5].content!.map((x) => x.marks?.[0]), [{ type: "strike" }, undefined, { type: "link", attrs: { href: "https://e.x/?a=1&b=2", title: "T" } }]);
});
test("a body is accepted as { format, value } or a string; errors name the problem", () => {
  assert.equal(parseBody("<p>x</p>").doc.content!.length, 1);
  assert.equal(parseBody({ format: "markdown", value: "# h" }).doc.content![0].type, "heading");
  assert.throws(() => parseBody({ format: "storage", value: "x" }), BodyError);
  assert.throws(() => parseBody({ value: "<marquee>x</marquee>" }), (e: any) => e instanceof BodyError && /<marquee>/.test(e.message));
  assert.throws(() => parseBody(undefined), BodyError);
  assert.deepEqual(renderBody(doc(p(t("x"), { type: "status", attrs: { text: "S", color: "red", localId: "s1" } })), "html").body,
    { format: "html", value: '<p>x<span data-local-id="s1" data-type="status" data-color="red">S</span></p>' });
});

console.log(`adf: ${n} tests passed`);
