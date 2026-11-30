// Offline tests for section-aware storage editing. Run: npm test
import assert from "node:assert/strict";
import { applyEdits, numberTasks, outline, markdownToStorage, removedByChange, sectionStorage, toStorage } from "../src/core/storage";
import { htmlToMarkdown, toResultParts, toResultText } from "../src/core/format";
import { countMatches, pageIdFrom, storageText, TOOLS } from "../src/core/tools";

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

t("a section id names the section of the page as it was read, also after an earlier operation in the same call", () => {
  const doc = "<h1>A</h1><p>a</p><h1>B</h1><p>b</p><h1>C</h1><p>c</p><h1>D</h1><p>d</p>"; // read: s2 = B, s3 = C
  assert.equal(applyEdits(doc, [{ op: "delete_section", section: "s2" }, { op: "delete_section", section: "s3" }]).storage, "<h1>A</h1><p>a</p><h1>D</h1><p>d</p>");
  assert.equal(applyEdits(doc, [{ op: "insert_before_section", section: "s1", content: "# New" }, { op: "replace_section", section: "s2", content: "x" }]).storage,
    "<h1>New</h1><h1>A</h1><p>a</p><h1>B</h1><p>x</p><h1>C</h1><p>c</p><h1>D</h1><p>d</p>");
  // a section removed by an earlier operation is refused, not pointed at its neighbour
  assert.throws(() => applyEdits(doc, [{ op: "delete_section", section: "s2" }, { op: "append_to_section", section: "s2", content: "x" }]), /operation #2 .*cannot be located/);
  assert.throws(() => applyEdits(doc, [{ op: "delete_section", section: "s1" }, { op: "delete_section", section: "s9" }]), /not found in the page as it was read/);
  // same heading twice: refuse rather than guess which one is meant
  assert.throws(() => applyEdits("<h1>X</h1><p>1</p><h1>X</h1><p>2</p>", [{ op: "delete_section", section: "s1" }, { op: "append_to_section", section: "s2", content: "x" }]), /cannot be located/);
  // heading text is looked up in the edited text, so a section added by an earlier operation can be the target
  assert.ok(applyEdits(doc, [{ op: "insert_after_section", section: "s1", content: "# Extra" }, { op: "append_to_section", section: "Extra", content: "more" }])
    .storage.includes("<h1>Extra</h1><p>more</p><h1>B</h1>"));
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
  // a link to another site names a different page here: refused when the configured site is known
  const own = "https://x.atlassian.net";
  assert.equal(pageIdFrom({ url: `${site}/spaces/ENG/pages/655479/T` }, own), "655479");
  assert.equal(pageIdFrom({ url: "/wiki/spaces/ENG/pages/655479/T" }, own), "655479");
  assert.equal(pageIdFrom({ pageId: "655479" }, own), "655479");
  for (const url of ["https://other.atlassian.net/wiki/spaces/ENG/pages/655479/T", "https://wiki.old.example/pages/viewpage.action?pageId=655479",
    "other.atlassian.net/wiki/spaces/ENG/pages/655479", "https://other.atlassian.net/wiki/x/dwAK"])
    assert.throws(() => pageIdFrom({ url }, own), /not on x.atlassian.net/, url);
});

t("replace_text all=true changes the page text and leaves file names / link addresses inside tags alone", () => {
  const p = `<p>Release v1.2 notes</p><p><ac:image><ri:attachment ri:filename="diagram-v1.2.png" /></ac:image></p><p><a href="https://example.com/docs/v1.2/setup">setup v1.2</a></p>` +
    `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[if (a < b) run v1.2]]></ac:plain-text-body></ac:structured-macro>`;
  const r = applyEdits(p, [{ op: "replace_text", find: "v1.2", replace: "v1.3", all: true }]);
  assert.equal(r.storage, p.replace("Release v1.2", "Release v1.3").replace("setup v1.2", "setup v1.3").replace("run v1.2", "run v1.3"));
  assert.deepEqual(r.skipped, [{ find: "v1.2", insideTags: 2 }]);
  // asked for: attributes too
  const every = applyEdits(p, [{ op: "replace_text", find: "v1.2", replace: "v1.3", all: true, includeAttributes: true }]);
  assert.ok(!every.storage.includes("v1.2")); assert.deepEqual(every.skipped, []);
  // find that is markup itself, or one chosen match, is taken literally
  assert.ok(applyEdits(p, [{ op: "replace_text", find: 'ri:filename="diagram-v1.2.png" />', replace: 'ri:filename="d.png" />', all: true }]).storage.includes('ri:filename="d.png"'));
  assert.ok(applyEdits(p, [{ op: "replace_text", find: "v1.2", replace: "v9", occurrence: 2 }]).storage.includes("diagram-v9.png"));
  // nothing in the text: say so instead of answering ok with no change
  assert.throws(() => applyEdits(p, [{ op: "replace_text", find: "example.com", replace: "example.org", all: true }]), /all 1 matches are inside tags/);
});

t("markdown task lists become Confluence tasks, each with an id that is free on the page", () => {
  const s = markdownToStorage("- [x] done **one**\n- [ ] todo\n\ntext\n\n- [ ] mixed\n- plain");
  assert.ok(s.includes("<ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>done <strong>one</strong></ac:task-body></ac:task>" +
    "<ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>todo</ac:task-body></ac:task></ac:task-list>"));
  assert.ok(s.includes("<li>☐ mixed</li>")); // a list that mixes tasks and plain items stays a list
  const page = `<ac:task-list><ac:task><ac:task-id>7</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>old</ac:task-body></ac:task></ac:task-list>` +
    `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[<ac:task>in code</ac:task>]]></ac:plain-text-body></ac:structured-macro>`;
  const numbered = numberTasks(page + markdownToStorage("- [ ] a\n- [ ] b"));
  assert.ok(numbered.startsWith(page)); // tasks that have an id, and code, are untouched
  assert.deepEqual([...numbered.matchAll(/<ac:task-id>(\d+)/g)].map((m) => m[1]), ["7", "8", "9"]);
  assert.equal(numberTasks(page), page);
});

t("what a change removes is reported: rich elements by kind, headings by title", () => {
  const before = `<h1>A</h1><p><ac:image><ri:attachment ri:filename="a.png" /></ac:image> <ac:link><ri:user ri:account-id="u" /></ac:link></p>` +
    `<h2>Sub</h2><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">X-1</ac:parameter></ac:structured-macro><h1>B</h1><p>b</p>`;
  const after = applyEdits(before, [{ op: "replace_section", section: "A", content: "rewritten from markdown" }]).storage;
  assert.deepEqual(removedByChange(before, after), { elements: { "macro:jira": 1, images: 1, mentions: 1 }, headings: ["Sub"] });
  assert.equal(removedByChange(before, applyEdits(before, [{ op: "append", content: "more" }]).storage), undefined);
});

t("reading: tables, struck-out text, task state and code blocks survive the conversion to markdown (HTML as Confluence Cloud renders it)", () => {
  const table = htmlToMarkdown(`<div class="table-wrap"><table class="confluenceTable"><tbody><tr><th class="confluenceTh">Service</th><th class="confluenceTh">Owner</th><th class="confluenceTh">Budget</th></tr>` +
    `<tr><td class="confluenceTd">Web</td><td class="confluenceTd" /><td class="confluenceTd">250</td></tr>` +
    `<tr><td class="confluenceTd"><p>Batch</p><ul><li>nightly</li></ul></td><td class="confluenceTd">Bob | Cy</td><td class="confluenceTd"><strong>75</strong></td></tr></tbody></table></div>`);
  assert.equal(table, "| Service | Owner | Budget |\n| --- | --- | --- |\n| Web |  | 250 |\n| Batch<br>-   nightly | Bob \\| Cy | **75** |");
  const merged = htmlToMarkdown(`<table><tbody><tr><th>Key</th><th colspan="2">Value</th></tr><tr><td rowspan="2">k1</td><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>`);
  assert.ok(merged.startsWith("| Key | Value | Value |\n| --- | --- | --- |\n| k1 | a | b |\n| k1 | c | d |")); assert.match(merged, /merged cells/);
  assert.equal(htmlToMarkdown(`<p>Deadline: <s>15 Dec</s> 20 Dec. <del>Step 3</del> <span style="text-decoration: line-through;">port 8080</span> x<sup>2</sup></p>`),
    "Deadline: ~~15 Dec~~ 20 Dec. ~~Step 3~~ ~~port 8080~~ x<sup>2</sup>");
  assert.equal(htmlToMarkdown(`<ul class="inline-task-list"><li class="checked" data-inline-task-id="1">Backup DB</li><li data-inline-task-id="2">Deploy</li></ul>`),
    "- [x] Backup DB\n- [ ] Deploy");
  assert.equal(htmlToMarkdown(`<div class="code panel"><div class="codeContent"><pre class="syntaxhighlighter-pre" data-syntaxhighlighter-params="brush: bash; gutter: false">export MAX_CONN=10\nrm -rf build/*\nif (a &lt; b) x[0]</pre></div></div>`),
    "```bash\nexport MAX_CONN=10\nrm -rf build/*\nif (a < b) x[0]\n```");
  assert.match(htmlToMarkdown(`<span class="jira-issue" data-jira-key="X-1"><a href="https://x.atlassian.net/browse/X-1">X-1</a> - <span class="summary">Getting issue details...</span> <span>STATUS</span></span>`),
    /^\[X-1\]\(https:\/\/x\.atlassian\.net\/browse\/X-1\) \[Jira issue: summary and status are not part of the page/);
});

t("inline comment anchor: page text ignores tags / markers, decodes entities, counts matches", () => {
  const s = `<h1>Alpha</h1><p>hello world one. <ac:inline-comment-marker ac:ref="x">hello <strong>world</strong></ac:inline-comment-marker> two &amp; three.</p>` +
    `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">ts</ac:parameter><ac:plain-text-body><![CDATA[hello world < b]]></ac:plain-text-body></ac:structured-macro>`;
  const text = storageText(s);
  assert.equal(text, "Alphahello world one. hello world two & three."); // code macro body and parameters are not anchorable
  assert.equal(countMatches(text, "hello world"), 2);
  assert.equal(countMatches(text, "two & three"), 1);
  assert.equal(countMatches(text, "missing"), 0);
  assert.equal(countMatches("aaaa", "aa"), 2); // non-overlapping
  assert.equal(countMatches(text, ""), 0);
});

t("tool manifest: unique names / reference names, write tools are flagged", () => {
  assert.equal(new Set(TOOLS.map((x) => x.name)).size, TOOLS.length);
  assert.equal(new Set(TOOLS.map((x) => x.toolReferenceName)).size, TOOLS.length);
  for (const name of ["confluence_set_labels", "confluence_move_page",
    "confluence_restore_version", "confluence_upload_attachment", "confluence_create_content"])
    assert.equal(TOOLS.find((x) => x.name === name)?.readOnly, false, name);
  // Deleting and archiving are left to the user in Confluence.
  assert.deepEqual(TOOLS.filter((x) => /delete|archive|trash|purge/i.test(x.name)).map((x) => x.name), []);
  for (const name of ["confluence_get_page_info", "confluence_get_comments", "confluence_list_attachments"])
    assert.equal(TOOLS.find((x) => x.name === name)?.readOnly, true, name);
});

t("results are sent in full; a large body becomes a text part of its own", () => {
  const small = { id: "1", body: "short" };
  assert.deepEqual(toResultParts(small), [JSON.stringify(small)]);

  const body = Array.from({ length: 900 }, (_, k) => `line ${k} of the page`).join("\n");
  const parts = toResultParts({ id: "1", title: "T", body, format: "markdown" });
  assert.equal(parts.length, 2);
  assert.equal(parts[1], body); // nothing cut, real line breaks
  const meta = JSON.parse(parts[0]);
  assert.deepEqual(Object.keys(meta), ["id", "title", "body", "format"]);
  assert.equal(meta.body, `[${body.length} chars: the text that follows this JSON]`);

  // A big result with no long text of its own (lists) stays one JSON part, uncut.
  const list = { results: Array.from({ length: 400 }, (_, k) => ({ id: k, title: `Item number ${k}` })) };
  assert.deepEqual(toResultParts(list), [JSON.stringify(list)]);

  // maxChars > 0 is the old cap.
  const capped = toResultParts({ id: "1", body }, 5000);
  assert.equal(capped.length, 1);
  assert.ok(capped[0].length <= 5000 + 80 && capped[0].includes("…[truncated "));
});

t("text copied from a cut result is refused on write", () => {
  const cut = toResultText({ body: "x".repeat(30000) }, 20000);
  const copied = JSON.parse(cut).body as string;
  assert.throws(() => toStorage(copied), /truncation marker/);
  assert.throws(() => toStorage("<p>a</p>[Tool response was too long and was truncated.]<p>b</p>", "storage"), /truncation marker/);
  assert.throws(() => applyEdits(PAGE, [{ op: "replace_text", find: "Hello", replace: copied }]), /operation #1 \(replace_text\).*truncation marker/);
  assert.throws(() => applyEdits(PAGE, [{ op: "replace_section", section: "Setup", content: copied }]), /truncation marker/);
  assert.equal(toStorage("The log was truncated at 5 chars."), "<p>The log was truncated at 5 chars.</p>");
});

console.log(`${n} tests passed`);
