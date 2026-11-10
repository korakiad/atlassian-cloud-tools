// Offline tests for section-aware storage editing. Run: npm test
import assert from "node:assert/strict";
import { applyEdits, outline, markdownToStorage, sectionStorage } from "../src/core/storage";
import { pageIdFrom } from "../src/core/tools";

const MACRO = `<ac:structured-macro ac:name="info" ac:schema-version="1" ac:macro-id="m1"><ac:rich-text-body><p>Keep&nbsp;me &amp; my <ri:user ri:account-id="abc"/></p></ac:rich-text-body></ac:structured-macro>`;
const PAGE =
  `<h1>Intro</h1><p>Hello</p>${MACRO}` +
  `<h2>Setup</h2><p>Step 1</p><ul><li>a</li></ul>` +
  `<h2>Usage</h2><p>Run it</p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[x < y && <h2>not a heading</h2>]]></ac:plain-text-body></ac:structured-macro>` +
  `<ac:layout><ac:layout-section ac:type="two_equal"><ac:layout-cell><h3>Left</h3><p>L</p></ac:layout-cell><ac:layout-cell><h3>Right</h3><p>R</p></ac:layout-cell></ac:layout-section></ac:layout>` +
  `<h1>Appendix</h1><p>End</p>`;

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok -", name); };

t("outline finds headings at any depth, ignores CDATA", () => {
  const o = outline(PAGE);
  assert.deepEqual(o.map((s) => `${s.id}:${s.level}:${s.title}`),
    ["s1:1:Intro", "s2:2:Setup", "s3:2:Usage", "s4:3:Left", "s5:3:Right", "s6:1:Appendix"]);
});

t("h1 section spans its h2 subsections up to next h1", () => {
  const { storage } = sectionStorage(PAGE, "Intro");
  assert.ok(storage.startsWith("<h1>Intro</h1>") && storage.includes("<h2>Usage</h2>") && !storage.includes("Appendix"));
});

t("section inside a layout cell ends at the cell boundary", () => {
  assert.equal(sectionStorage(PAGE, "Left").storage, "<h3>Left</h3><p>L</p>");
});

t("replace_section keeps heading and preserves the rest byte-for-byte", () => {
  const r = applyEdits(PAGE, [{ op: "replace_section", section: "Setup", content: "New **steps**" }]);
  assert.ok(r.storage.includes("<h2>Setup</h2><p>New <strong>steps</strong></p><h2>Usage</h2>"));
  assert.ok(r.storage.includes(MACRO));
  assert.equal(r.storage.replace(/<h2>Setup<\/h2>.*?<h2>Usage<\/h2>/s, ""), PAGE.replace(/<h2>Setup<\/h2>.*?<h2>Usage<\/h2>/s, ""));
});

t("replace_text must be unique unless occurrence/all", () => {
  assert.throws(() => applyEdits(PAGE, [{ op: "replace_text", find: "<p>", replace: "<p>!" }]), /occurs \d+ times/);
  const r = applyEdits(PAGE, [{ op: "replace_text", find: "Step 1", replace: "Step one" }]);
  assert.ok(r.storage.includes("<p>Step one</p>"));
});

t("insert_after_section / delete_section / append", () => {
  const r = applyEdits(PAGE, [
    { op: "insert_after_section", section: "s2", content: "## Extra\n\ntext" },
    { op: "delete_section", section: "Appendix" },
    { op: "append", content: "<p>tail</p>", contentFormat: "storage" },
  ]);
  assert.ok(r.storage.includes("<ul><li>a</li></ul><h2>Extra</h2>\n<p>text</p><h2>Usage</h2>"));
  assert.ok(!r.storage.includes("Appendix") && r.storage.endsWith("<p>tail</p>"));
});

t("a section never swallows a following layout that holds same/higher-level headings", () => {
  const p = `<h2>A</h2><h3>Last</h3><p>x</p>${"<ac:layout><ac:layout-section><ac:layout-cell><h2>Col</h2><p>c</p></ac:layout-cell></ac:layout-section></ac:layout>"}<p>after</p>`;
  assert.equal(sectionStorage(p, "Last").storage, "<h3>Last</h3><p>x</p>");
  assert.equal(sectionStorage(p, "A").storage, "<h2>A</h2><h3>Last</h3><p>x</p>");
  // but an h2 does contain a following panel that only holds h3s
  const q = `<h2>B</h2><ac:structured-macro ac:name="info"><ac:rich-text-body><h3>In</h3></ac:rich-text-body></ac:structured-macro><h2>C</h2>`;
  assert.ok(sectionStorage(q, "B").storage.includes("<h3>In</h3>"));
});

t("ambiguous heading asks for section id", () => {
  const dup = PAGE + "<h2>Setup</h2><p>again</p>";
  assert.throws(() => sectionStorage(dup, "Setup"), /appears 2 times.*s2/);
});

t("markdown → storage: code macro with CDATA, XHTML void tags, tables", () => {
  const s = markdownToStorage("# T\n\nline<br>\n\n```ts\nconst a = 1 < 2; // ]]> edge\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---");
  assert.ok(s.includes('<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">ts</ac:parameter>'));
  assert.ok(s.includes("<![CDATA[const a = 1 < 2; // ]]]]><![CDATA[> edge"));
  assert.ok(s.includes("<br/>") && s.includes("<hr/>") && s.includes("<table>"));
});

t("pageIdFrom: id, page / blog / tiny-link URLs (ids checked against a real Cloud site)", () => {
  const site = "https://x.atlassian.net/wiki";
  assert.equal(pageIdFrom({ pageId: " 655479 " }), "655479");
  assert.equal(pageIdFrom({ url: `${site}/spaces/ENG/pages/655479/Some+Title` }), "655479");
  assert.equal(pageIdFrom({ url: `${site}/pages/viewpage.action?pageId=360510` }), "360510");
  assert.equal(pageIdFrom({ url: `${site}/spaces/ENG/blog/2026/11/05/98421/Post+title` }), "98421");
  assert.equal(pageIdFrom({ url: `${site}/blog/98421` }), "98421");
  assert.equal(pageIdFrom({ url: `${site}/x/dwAK` }), "655479");
  assert.equal(pageIdFrom({ url: `${site}/x/-QAC?atlOrigin=abc` }), "131325"); // "-" stands for "/"
  assert.equal(pageIdFrom({ url: `${site}/x/4_sXAQ` }), "18344931");           // "_" stands for "+"
  assert.equal(pageIdFrom({ pageId: `${site}/spaces/ENG/pages/655479` }), "655479"); // URL passed as pageId
  assert.throws(() => pageIdFrom({ url: "https://wiki.old.example/display/ENG/Some+Title" }));
  assert.throws(() => pageIdFrom({}));
});

console.log(`${n} tests passed`);
