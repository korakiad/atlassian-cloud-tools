// Real e2e for confluence_copy_page. Env: ATL_SITE, ATL_CRED_FILE, E2E_PARENT, E2E_BIG_PAGE (id of the ~1 MB page from e2e.ts)
import { readFileSync } from "fs";
import { AtlassianClient } from "../src/core/client";
import { TOOLS } from "../src/core/tools";
import { outline } from "../src/core/storage";

const site = process.env.ATL_SITE!;
const cred = readFileSync(process.env.ATL_CRED_FILE!, "utf8").replace(/^﻿/, "").trim();
const [email, ...rest] = cred.split(":");
const c = new AtlassianClient({ siteUrl: site, email, apiToken: rest.join(":") });
const tool = (n: string) => TOOLS.find((t) => t.name === n)!;
const PARENT = process.env.E2E_PARENT!, BIG = process.env.E2E_BIG_PAGE!;
const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");

let failures = 0;
const check = (cond: boolean, msg: string) => { console.log(`   ${cond ? "PASS" : "FAIL"} ${msg}`); if (!cond) failures++; };
const macroCounts = (s: string) => {
  const m: Record<string, number> = {};
  for (const x of s.matchAll(/<ac:structured-macro\b[^>]*\bac:name="([^"]+)"/g)) m[x[1]] = (m[x[1]] ?? 0) + 1;
  return JSON.stringify(Object.fromEntries(Object.entries(m).sort()));
};
const storageOf = async (id: string) => (await c.request("GET", `/wiki/api/v2/pages/${id}`, { query: { "body-format": "storage" } })).body.storage.value as string;
const viewOf = async (id: string) => (await c.request("GET", `/wiki/api/v2/pages/${id}`, { query: { "body-format": "view" } })).body.view.value as string;
const attachmentsOf = async (id: string) => (await c.request("GET", `/wiki/api/v2/pages/${id}/attachments`, { query: { limit: 50 } })).results as any[];

/** A published test page, created straight through REST: confluence_create_page only makes drafts. */
async function createPublished(parentId: string, title: string, storage: string): Promise<any> {
  const parent = await c.request("GET", `/wiki/api/v2/pages/${parentId}`);
  return c.request("POST", "/wiki/api/v2/pages", { body: { spaceId: parent.spaceId, parentId, title, status: "current",
    body: { representation: "storage", value: storage } } });
}

async function uploadPng(pageId: string, name: string) {
  // 1x1 PNG
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const fd = new FormData();
  fd.append("file", new Blob([png], { type: "image/png" }), name);
  const r = await fetch(`${site}/wiki/rest/api/content/${pageId}/child/attachment`, { method: "POST", body: fd,
    headers: { Authorization: "Basic " + Buffer.from(cred).toString("base64"), "X-Atlassian-Token": "no-check" } });
  if (!r.ok) throw new Error(`upload ${r.status} ${await r.text()}`);
}

async function main() {
  // ---------- 1. small source page with an attachment + image ----------
  console.log("## setup: source page with attachment-backed image");
  const src = await createPublished(PARENT, `Copy src ${stamp}`,
    `<h2>Intro</h2><p>see image</p><ac:image><ri:attachment ri:filename="pixel.png" /></ac:image>` +
      `<h2>Code</h2><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[x < 1]]></ac:plain-text-body></ac:structured-macro>` +
      `<h2>Version</h2><p>Release v1.0.0</p>`);
  await uploadPng(src.id, "pixel.png");
  check((await attachmentsOf(src.id)).length === 1, `source ${src.id} has 1 attachment`);

  // ---------- 2. plain clone keeps attachments; image resolves on the copy ----------
  console.log("\n## clone whole page (server-side), attachments on");
  const cp: any = await tool("confluence_copy_page").run(c, { pageId: src.id, title: `Copy dst ${stamp}`, parentId: PARENT });
  check(cp.ok && cp.attachmentsCopied === 1, `copy ${cp.id} created, attachmentsCopied=${cp.attachmentsCopied}`);
  const v = await viewOf(cp.id);
  check(/<img[^>]+pixel\.png/.test(v) && !/unknown-attachment|missing/i.test(v), "image on the copy renders from its own attachment");
  check(macroCounts(await storageOf(cp.id)) === macroCounts(await storageOf(src.id)), "macro set identical to source");

  // ---------- 3. clone + operations (bump version) ----------
  console.log("\n## clone + replace_text operation");
  const cp2: any = await tool("confluence_copy_page").run(c, { pageId: src.id, title: `Copy v2 ${stamp}`, parentId: PARENT,
    operations: [{ op: "replace_text", find: "v1.0.0", replace: "v2.0.0" }] });
  const s2 = await storageOf(cp2.id);
  check(cp2.ok && s2.includes("v2.0.0") && !s2.includes("v1.0.0") && cp2.attachmentsCopied === 1, "copy has v2.0.0, source text replaced, attachment kept");
  check((await storageOf(src.id)).includes("v1.0.0"), "source page unchanged");

  // ---------- 4. duplicate title is refused with guidance ----------
  console.log("\n## duplicate title");
  const dup: any = await tool("confluence_copy_page").run(c, { pageId: src.id, title: `Copy dst ${stamp}`, parentId: PARENT });
  check(dup.ok && dup.title === `Copy dst ${stamp} (2)` && !!dup.note, `Confluence auto-renamed: "${dup.title}"; note returned`);

  // ---------- 5. 1 MB page: full clone ----------
  console.log("\n## clone the ~1 MB page (no transform)");
  let t0 = Date.now();
  const big: any = await tool("confluence_copy_page").run(c, { pageId: BIG, title: `Big clone ${stamp}`, parentId: PARENT });
  const bigSrc = await storageOf(BIG), bigDst = await storageOf(big.id);
  check(big.ok && macroCounts(bigDst) === macroCounts(bigSrc), `cloned in ${Date.now() - t0} ms; ${bigSrc.length} → ${bigDst.length} chars; macros identical`);

  // ---------- 6. 1 MB page: dry run then real keepSections + operation ----------
  console.log("\n## clone only 2 sections of the 1 MB page + operation");
  const sel = ["Section 3: Component 3", "Section 300: Component 300"];
  const dry: any = await tool("confluence_copy_page").run(c, { pageId: BIG, title: `Big extract ${stamp}`, parentId: PARENT, keepSections: sel,
    operations: [{ op: "replace_text", find: "TOKEN-3-UNIQUE", replace: "TOKEN-3-CLONED" }], dryRun: true });
  check(dry.ok && dry.dryRun && dry.newStorageChars < 10000, `dryRun: ${dry.source?.storageChars} → ${dry.newStorageChars} chars, kept ${JSON.stringify(dry.keptSections)}`);
  t0 = Date.now();
  const ex: any = await tool("confluence_copy_page").run(c, { pageId: BIG, title: `Big extract ${stamp}`, parentId: PARENT, keepSections: sel,
    operations: [{ op: "replace_text", find: "TOKEN-3-UNIQUE", replace: "TOKEN-3-CLONED" }] });
  const exS = await storageOf(ex.id);
  const titles = outline(exS).map((x) => x.title);
  check(ex.ok && titles.join("|") === "Section 3: Component 3|Panel heading 3|Details 3|Section 300: Component 300|Panel heading 300|Details 300",
    `extract created in ${Date.now() - t0} ms with headings: ${titles.join(" | ")}`);
  check(exS.includes("TOKEN-3-CLONED") && exS.includes("TOKEN-300-UNIQUE") && !exS.includes("TOKEN-4-UNIQUE"), "operation applied; other sections absent");
  check(macroCounts(exS) === JSON.stringify({ code: 4, expand: 2, info: 2, jira: 2, note: 2, status: 2 }), `macros ${macroCounts(exS)}`);
  const bad: any = await tool("confluence_copy_page").run(c, { pageId: BIG, keepSections: ["No such heading"], dryRun: true });
  check(bad.ok === false && bad.reason === "edit_failed", `unknown section refused: ${bad.guidance?.slice(0, 70)}`);

  // ---------- 7. tree copy ----------
  console.log("\n## tree copy (parent + 2 children) with title prefix");
  const root = await createPublished(PARENT, `Tree ${stamp}`, "<p>root</p>");
  for (const k of [1, 2]) await createPublished(root.id, `Tree ${stamp} child ${k}`, `<p>child ${k}</p>`);
  t0 = Date.now();
  let task: any = await tool("confluence_copy_page").run(c, { pageId: root.id, includeChildren: true, parentId: PARENT, titlePrefix: "Clone - " });
  while (task.finished === false) task = await tool("confluence_copy_page").run(c, { taskId: task.taskId });
  check(task.ok && task.successful, `tree copy finished in ${Date.now() - t0} ms: ${JSON.stringify(task.messages)}`);
  const newRoot = await c.request("GET", `/wiki/api/v2/pages/${task.newRootPageId}`);
  const kids = (await c.request("GET", `/wiki/api/v2/pages/${task.newRootPageId}/children`)).results.map((x: any) => x.title).sort();
  check(newRoot.title === `Clone - Tree ${stamp}` && newRoot.parentId === PARENT && task.pagesCopied === 3, `new root ${task.newRootPageId} "${newRoot.title}", pagesCopied=${task.pagesCopied}`);
  check(kids.join("|") === `Clone - Tree ${stamp} child 1|Clone - Tree ${stamp} child 2`, `children: ${kids.join(" | ")}`);

  console.log(`\n${failures ? `${failures} FAILURE(S)` : "ALL CHECKS PASSED"}`);
  process.exitCode = failures ? 1 : 0;
}
main().catch((e) => { console.error("FATAL", e); process.exitCode = 1; });
