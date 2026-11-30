// Probe against a real site: can an already-published page be edited as a DRAFT through REST v2, leaving the published version alone?
// It runs three of the four checks; the other one is manual and the script prints what to open:
//   1. PUT status=draft on a published page is accepted, and the published page does not change
//   2. reading with get-draft=true returns the new draft
//   3. (manual) the editor shows the draft, and Publish works
//   4. the same when a draft already exists
// Env: ATL_SITE, ATL_CRED_FILE (one line "email:token"), E2E_PARENT (parent page id; the test page is created under it)
// Optional:
//   E2E_PAGE=<id>     probe this published page instead of creating one. Use it after typing a change in the editor without
//                     publishing, to see what happens to a draft made in the editor. The page is never deleted, but its
//                     pending draft IS overwritten: only use a test page of your own.
//   E2E_CLEANUP=1     delete the page the script created when it is done (check 3 can then not be done)
//   E2E_VERIFY=<id>   only report the published state of a page: run it after pressing Publish for check 3
import { readFileSync } from "fs";
import { AtlassianClient, AtlassianError, type Query } from "../src/core/client";
import { TOOLS } from "../src/core/tools";

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) { console.error(`Missing env ${name}. Set ATL_SITE, ATL_CRED_FILE and E2E_PARENT (or E2E_PAGE / E2E_VERIFY instead of E2E_PARENT).`); process.exit(2); }
  return v;
};
const site = need("ATL_SITE").replace(/\/+$/, "");
const [email, ...rest] = readFileSync(need("ATL_CRED_FILE"), "utf8").replace(/^﻿/, "").trim().split(":");
const c = new AtlassianClient({ siteUrl: site, email, apiToken: rest.join(":") });
const tool = (n: string) => TOOLS.find((t) => t.name === n)!;
const pagePath = (id: string) => `/wiki/api/v2/pages/${encodeURIComponent(id)}`;
const why = (e: unknown) => e instanceof AtlassianError ? `${e.status} ${e.message}` : String((e as Error)?.message ?? e);
const tail = (s: string, n = 160) => (s.length > n ? "…" + s.slice(-n) : s).replace(/\s+/g, " ");

let failures = 0;
/** Ids of pages a draft save made besides the test page (a save that answers with another id). */
const strays = new Set<string>();
const check = (cond: boolean, msg: string) => { console.log(`   ${cond ? "PASS" : "FAIL"} ${msg}`); if (!cond) failures++; return cond; };
const info = (msg: string) => console.log(`   info ${msg}`);

interface Snapshot { id: string; status: string; version: number | undefined; title: string; spaceId: string; storage: string; links: Record<string, string> }
type Failed = { error: string };

async function read(id: string, query: Query = {}): Promise<Snapshot | Failed> {
  try {
    const p = await c.request("GET", pagePath(id), { query: { "body-format": "storage", ...query } });
    const storage = p?.body?.storage?.value;
    if (typeof storage !== "string") return { error: "the answer has no storage body" };
    return { id: String(p.id), status: p.status, version: p.version?.number, title: p.title, spaceId: String(p.spaceId), storage, links: p._links ?? {} };
  } catch (e) { return { error: why(e) }; }
}
const describe = (s: Snapshot | Failed) => "error" in s ? `failed: ${s.error}` : `status ${s.status}, v${s.version}, ${s.storage.length} chars`;

async function putDraft(page: Snapshot, storage: string, number: number): Promise<{ p: any } | Failed> {
  try {
    return { p: await c.request("PUT", pagePath(page.id), { body: { id: page.id, status: "draft", title: page.title,
      body: { representation: "storage", value: storage }, version: { number } } }) };
  } catch (e) { return { error: why(e) }; }
}

/** Saves a draft on a published page and checks what changed. created = the page was made for this run;
 *  previous = the marker of the draft this script saved just before, if any. */
async function probe(label: string, id: string, created: boolean, marker: string, previous?: string): Promise<void> {
  console.log(`\n## ${label}`);
  const pub = await read(id);
  if ("error" in pub || pub.status !== "current") { check(false, `page ${id} must be a published page (${describe(pub)})`); return; }
  const draftBefore = await read(id, { "get-draft": true });
  info(`before: published ${describe(pub)}; get-draft=true → ${describe(draftBefore)}` +
    ("error" in draftBefore ? "" : draftBefore.storage === pub.storage ? " (same text as published: no pending draft seen)" : `, differs from published and ends "${tail(draftBefore.storage)}"`));

  // 1. the save: the draft is the published text plus one marked paragraph
  const body = `${pub.storage}<p>${marker}</p>`;
  let put = await putDraft(pub, body, 1);
  const asDocumented = check(!("error" in put), `1. PUT status=draft with version 1 is accepted${"error" in put ? `: ${put.error}` : ""}`);
  if (!asDocumented && pub.version !== undefined) {
    put = await putDraft(pub, body, pub.version + 1);
    info(`the same PUT with version ${pub.version + 1} (current + 1): ${"error" in put ? put.error : "accepted"}`);
  }
  if ("error" in put) return;
  const saved = put.p;
  info(`PUT answer: id ${saved?.id}, status ${saved?.status}, version ${saved?.version?.number}`);
  if (!check(String(saved?.id) === id, `1. the answer is the same page (id ${saved?.id}), not a second one`) && saved?.id !== undefined) strays.add(String(saved.id));

  const after = await read(id);
  check(!("error" in after) && after.status === "current" && after.version === pub.version && after.storage === pub.storage,
    `1. the published page is unchanged (was v${pub.version}, ${pub.storage.length} chars; now ${describe(after)})` +
    (!("error" in after) && after.storage.includes(marker) ? " — IT NOW CONTAINS THE DRAFT TEXT" : ""));
  try {
    const same = await c.request("GET", "/wiki/api/v2/pages", { query: { title: pub.title, "space-id": pub.spaceId, limit: 25 } });
    const ids: string[] = (same.results ?? []).map((x: any) => String(x.id));
    check(ids.length === 1 && ids[0] === id, `1. exactly one published page has this title (ids: ${ids.join(", ") || "none"})`);
    if (created) for (const x of ids) if (x !== id) strays.add(x); // a title made for this run: any other page with it came from the save
  } catch (e) { check(false, `1. listing pages by title failed: ${why(e)}`); }

  // 2. reading the draft back
  const draft = await read(id, { "get-draft": true });
  check(!("error" in draft) && draft.storage.includes(marker), `2. get-draft=true returns the new draft (${describe(draft)})`);
  const byStatus = await read(id, { status: "draft" });
  info(`GET ?status=draft → ${describe(byStatus)}${"error" in byStatus ? "" : byStatus.storage.includes(marker) ? ", has the new draft" : ", does NOT have the new draft"}`);
  try {
    const viaTool: any = await tool("confluence_get_page").run(c, { pageId: id, draft: true, format: "storage" });
    check(String(viaTool.body ?? "").includes(marker), `2. confluence_get_page draft=true returns it (status ${viaTool.status}, v${viaTool.version})`);
    const plain: any = await tool("confluence_get_page").run(c, { pageId: id, format: "storage" });
    check(plain.body === pub.storage && plain.version === pub.version, `2. confluence_get_page without draft still returns the published v${plain.version}`);
  } catch (e) { check(false, `2. confluence_get_page failed: ${why(e)}`); }

  // 4. what happened to the draft that was already there
  if ("error" in draft) return;
  if (previous) check(!draft.storage.includes(previous),
    `4. the earlier draft was replaced, as the API reference says ("${previous}" is ${draft.storage.includes(previous) ? "STILL IN THE DRAFT" : "gone"})`);
  else if (!("error" in draftBefore) && draftBefore.storage !== pub.storage)
    info(`4. a draft was pending before this save and ended "${tail(draftBefore.storage)}". The draft now ends "${tail(draft.storage)}". Compare them to see whether the pending draft survived.`);
}

async function main() {
  if (process.env.E2E_VERIFY) {
    const p = await read(process.env.E2E_VERIFY);
    console.log(`## published state of page ${process.env.E2E_VERIFY}\n   ${describe(p)}`);
    if (!("error" in p)) console.log(`   draft markers in the published text: ${[...new Set(p.storage.match(/DRAFT-PROBE-[AB]-\d+/g) ?? [])].join(", ") || "none"}`);
    process.exitCode = "error" in p ? 1 : 0;
    return;
  }

  const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, "");
  let id = process.env.E2E_PAGE, created = false, publishedVersion: number | undefined;
  if (!id) {
    const parentId = need("E2E_PARENT");
    const parent = await c.request("GET", pagePath(parentId));
    const p = await c.request("POST", "/wiki/api/v2/pages", { body: { spaceId: parent.spaceId, parentId, title: `ACT e2e draft probe ${stamp}`, status: "current",
      body: { representation: "storage", value: `<h2>Published</h2><p>PUBLISHED-TEXT-${stamp}</p>` } } });
    id = String(p.id); created = true;
    console.log(`created published page ${id} v${p.version?.number}: ${site}/wiki${p._links?.webui ?? ""}`);
  } else console.log(`probing existing page ${id} (it will not be deleted)`);

  const a = `DRAFT-PROBE-A-${stamp}`, b = `DRAFT-PROBE-B-${stamp}`;
  await probe(created ? "checks 1 and 2: first draft save on a published page" : "checks 1, 2 and 4: draft save on the page as it is now", id, created, a);
  await probe("check 4: draft save when a draft already exists", id, created, b, a);

  const now = await read(id);
  if (!("error" in now)) publishedVersion = now.version;
  if (strays.size) console.log(`\n## extra pages\n   The draft saves made pages besides the test page: ${[...strays].join(", ")}. ` +
    (created && process.env.E2E_CLEANUP === "1" ? "They are deleted below if Confluence allows it." : "Delete them in Confluence."));
  if (created && process.env.E2E_CLEANUP === "1") {
    console.log(`\n## cleanup`);
    for (const x of [id, ...strays]) {
      try { await c.request("DELETE", pagePath(x), { query: { draft: true } }); info(`the draft of ${x} was deleted (DELETE ?draft=true)`); }
      catch (e) { info(`DELETE ?draft=true on ${x} was refused: ${why(e)}`); }
      try { await c.request("DELETE", pagePath(x)); info(`page ${x} moved to the trash`); }
      catch (e) { if (x === id) check(false, `could not delete page ${x}: ${why(e)}`); else info(`could not delete extra page ${x}: ${why(e)}`); }
    }
  } else {
    const links = "error" in now ? {} : now.links;
    const open = links.editui ? `${site}/wiki${links.editui}` : links.webui ? `${site}/wiki${links.webui}  (then press Edit)` : `page ${id} in Confluence (then press Edit)`;
    console.log(`\n## check 3 is manual`);
    console.log(`   Open the page in the editor: ${open}`);
    console.log(`   It should show the draft text reported above (expected: ${b}). Press Publish, then run:`);
    console.log(`     E2E_VERIFY=${id} npm run e2e:draft`);
    console.log(`   The published version should then be v${publishedVersion === undefined ? "N+1" : publishedVersion + 1} and contain ${b}.`);
    if (created) console.log(`   The test page is left in place for this. Delete it in Confluence when you are done.`);
  }

  console.log(`\n${failures ? `${failures} FAILURE(S)` : "ALL CHECKS PASSED"}`);
  process.exitCode = failures ? 1 : 0;
}
main().catch((e) => { console.error("FATAL", why(e)); process.exitCode = 1; });
