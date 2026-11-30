// Offline tests for the client and the write tools: fetch is replaced by a stub, redirects use local servers. Run: npm test
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AtlassianClient, AtlassianError } from "../src/core/client";
import { TOOLS } from "../src/core/tools";

type Reply = { status?: number; json?: unknown; text?: string };
type Call = { method: string; path: string; body?: any };
const realFetch = globalThis.fetch;

/** Replaces fetch; returns the list of requests the code under test sends. */
function stub(handler: (method: string, url: URL, body: any) => Reply): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method, path: url.pathname + url.search, body });
    const r = handler(init?.method, url, body);
    const status = r.status ?? 200;
    const payload = status === 204 ? null : r.text ?? JSON.stringify(r.json);
    return new Response(payload, { status, headers: { "content-type": r.text !== undefined ? "text/html; charset=utf-8" : "application/json" } });
  }) as typeof fetch;
  return calls;
}

/** A Confluence with one page: render always succeeds, PUT answers with what was saved (or with putReply). */
const confluence = (page: unknown, putReply?: (body: any) => Reply) => (method: string, url: URL, body: any): Reply => {
  const p = url.pathname;
  if (method === "GET" && /\/wiki\/api\/v2\/pages\/\d+$/.test(p)) return { json: page };
  if (method === "POST" && p.endsWith("/contentbody/convert/async/view")) return { json: { asyncId: "a1" } };
  if (method === "GET" && p.includes("/contentbody/convert/async/")) return { json: { status: "COMPLETED", value: "<p>ok</p>" } };
  if (method === "PUT") return putReply?.(body) ?? { json: { id: body.id, status: body.status, title: body.title, version: { number: body.version.number } } };
  if (method === "POST" && p === "/wiki/api/v2/pages")
    return { json: { id: "900", status: body.status, title: body.title, version: { number: 1 }, _links: { webui: "/spaces/ENG/pages/900/T", editui: "/pages/resumedraft.action?draftId=900" } } };
  if (method === "GET" && p === "/wiki/api/v2/spaces") return { json: { results: [{ id: "9", key: "ENG" }] } };
  return { status: 404, json: { message: "not stubbed" } };
};

const client = (siteUrl = "https://example.atlassian.net") => new AtlassianClient({ siteUrl, email: "user@example.invalid", apiToken: "token" });
const run = (name: string, input: unknown, c = client()) => TOOLS.find((x) => x.name === name)!.run(c, input);
const puts = (calls: Call[]) => calls.filter((x) => x.method === "PUT");
const failsWith = (status: number, message: RegExp) => (e: unknown) => {
  assert.ok(e instanceof AtlassianError, `expected an AtlassianError, got ${e}`);
  assert.equal(e.status, status);
  assert.match(e.message, message);
  return true;
};

const AT = "2026-11-30T06:52:05.610Z"; // time of a draft's last save, as a read returns it in lastModified
const HTML = "<!doctype html><html><head><title>Log in</title></head><body>Please sign in</body></html>";
const page = (over: Record<string, unknown> = {}) => ({ id: "123", title: "Runbook", status: "current", spaceId: "9", version: { number: 5 },
  body: { storage: { value: "<h1>A</h1><p>a</p><h1>B</h1><p>b</p><h1>C</h1><p>c</p>" } }, ...over });

let n = 0;
const t = async (name: string, fn: () => Promise<void>) => { await fn(); n++; console.log("ok -", name); };

async function main() {
  // ---------- client ----------
  await t("client: a 200 answer that is not JSON is an error, not a result", async () => {
    stub(() => ({ text: HTML }));
    await assert.rejects(client().request("GET", "/wiki/api/v2/pages/123"), failsWith(502, /Expected JSON from example\.atlassian\.net but got text\/html: Log in Please sign in/));
    await assert.rejects(client().request("GET", "/rest/api/3/myself"), (e: any) => /siteUrl/.test(e.guidance));
  });

  await t("client: JSON, empty and error answers behave as before", async () => {
    stub((_m, url) => url.pathname.endsWith("/gone") ? { status: 404, json: { errors: [{ title: "Cannot find a page with id [1]" }] } }
      : url.pathname.endsWith("/empty") ? { status: 204 } : url.pathname.endsWith("/blank") ? { text: " \n" } : { json: { id: "1" } });
    assert.deepEqual(await client().request("GET", "/ok"), { id: "1" });
    assert.equal(await client().request("DELETE", "/empty"), undefined);
    assert.equal(await client().request("PUT", "/blank"), undefined); // a body of white space only is an empty answer
    await assert.rejects(client().request("GET", "/gone"), failsWith(404, /Cannot find a page with id \[1\]/));
  });

  await t("client: a redirect is refused and never followed (cross-origin and same-origin)", async () => {
    globalThis.fetch = realFetch;
    const seen: string[] = [];
    const login = http.createServer((req, res) => { seen.push(`login ${req.url}`); res.writeHead(200, { "content-type": "text/html" }).end(HTML); });
    await new Promise<void>((r) => login.listen(0, "127.0.0.1", r));
    const loginPort = (login.address() as AddressInfo).port;
    const site = http.createServer((req, res) => {
      seen.push(`site ${req.url}`);
      if (req.url === "/login") return void res.writeHead(200, { "content-type": "text/html" }).end(HTML);
      res.writeHead(302, { location: req.url!.startsWith("/wiki") ? `http://localhost:${loginPort}/login?dest=secret` : "/login" }).end();
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const sitePort = (site.address() as AddressInfo).port;
    try {
      const c = client(`http://127.0.0.1:${sitePort}`);
      await assert.rejects(c.request("GET", "/wiki/api/v2/pages/123"), (e: any) => {
        assert.ok(e instanceof AtlassianError && e.status === 302);
        assert.equal(e.message, `Redirected to http://localhost:${loginPort}/login instead of answering the API call`); // query dropped
        return true;
      });
      await assert.rejects(c.request("PUT", "/rest/api/3/x", { body: { a: 1 } }), failsWith(302, new RegExp(`Redirected to http://127\\.0\\.0\\.1:${sitePort}/login `)));
      await assert.rejects(run("confluence_get_page", { pageId: "123" }, c), failsWith(302, /Redirected/));
      assert.deepEqual(seen, ["site /wiki/api/v2/pages/123", "site /rest/api/3/x", "site /wiki/api/v2/pages/123?body-format=storage"]); // the login pages were never requested
    } finally { login.close(); site.close(); }
  });

  // ---------- reading ----------
  await t("get_page: an answer without the body, or without an id, is an error and not an empty page", async () => {
    stub(confluence(page({ body: undefined })));
    await assert.rejects(run("confluence_get_page", { pageId: "123" }), failsWith(502, /returned page 123 without its storage body/));
    stub(confluence(page({ body: { storage: {} } })));
    await assert.rejects(run("confluence_get_page", { pageId: "123", format: "storage" }), failsWith(502, /without its storage body/));
    stub(confluence({ title: "no id here" }));
    await assert.rejects(run("confluence_get_page", { pageId: "123" }), failsWith(502, /did not return a page for id 123/));
    stub(confluence(page({ body: { storage: { value: "" } } }))); // a really empty page still reads as empty
    const r: any = await run("confluence_get_page", { pageId: "123", format: "storage" });
    assert.equal(r.body, ""); assert.equal(r.version, 5);
  });

  // ---------- edit ----------
  await t("edit_page: expectedVersion is required, before anything is sent", async () => {
    const calls = stub(confluence(page()));
    for (const expectedVersion of [undefined, null, "", "abc", 0, 1.5, -5, true, [5]])
      await assert.rejects(run("confluence_edit_page", { pageId: "123", expectedVersion, operations: [{ op: "append", content: "x" }] }), failsWith(400, /expectedVersion is required/));
    assert.equal(calls.length, 0);
    assert.ok((TOOLS.find((x) => x.name === "confluence_edit_page")!.inputSchema as any).required.includes("expectedVersion"));
  });

  await t("edit_page: a page that changed since the read is refused (section ids would point elsewhere)", async () => {
    // read at v5: s2 = B. Now v6 with a new heading on top: s2 = A.
    const calls = stub(confluence(page({ version: { number: 6 }, body: { storage: { value: "<h1>NEW</h1><p>n</p><h1>A</h1><p>a</p><h1>B</h1><p>b</p>" } } })));
    const r: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "delete_section", section: "s2" }] });
    assert.equal(r.ok, false); assert.equal(r.reason, "version_conflict"); assert.equal(r.currentVersion, 6);
    assert.match(r.guidance, /Do not just resend/);
    assert.equal(puts(calls).length, 0);
  });

  await t("edit_page: a page answered without its body is never saved over", async () => {
    const calls = stub(confluence(page({ body: undefined })));
    await assert.rejects(run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "append", content: "one new line" }] }), failsWith(502, /without its storage body/));
    assert.equal(puts(calls).length, 0);
  });

  await t("edit_page: saves version + 1 with only the edited part changed; a version given as text is accepted", async () => {
    const calls = stub(confluence(page()));
    const r: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: "5", operations: [{ op: "delete_section", section: "s2" }], versionMessage: "drop B" });
    assert.deepEqual(puts(calls).map((x) => x.body), [{ id: "123", status: "current", title: "Runbook",
      body: { representation: "storage", value: "<h1>A</h1><p>a</p><h1>C</h1><p>c</p>" }, version: { number: 6, message: "drop B", minorEdit: false } }]);
    assert.equal(r.ok, true); assert.equal(r.version, 6); assert.equal(r.changes[0].target, "B"); assert.equal(r.note, undefined);
  });

  await t("edit_page: section ids mean the page as read: across operations in one call, and flagged when an edit changes them", async () => {
    let calls = stub(confluence(page())); // read at v5: s1 = A, s2 = B, s3 = C
    const two: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "delete_section", section: "s1" }, { op: "delete_section", section: "s2" }] });
    assert.deepEqual(puts(calls).map((x) => x.body.body.value), ["<h1>C</h1><p>c</p>"]); // A and B, not A and C
    assert.match(two.sectionIdsChanged, /Read the outline again/);
    calls = stub(confluence(page()));
    const text: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "replace_text", find: "<p>b</p>", replace: "<p>bb</p>" }] });
    assert.equal(text.ok, true); assert.equal(text.sectionIdsChanged, undefined);
  });

  await t("edit_page / update_page: an answer without a version number is an error, not a conflict", async () => {
    const calls = stub(confluence(page({ version: undefined })));
    await assert.rejects(run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "append", content: "x" }] }), failsWith(502, /without a version number/));
    await assert.rejects(run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: "x" }), failsWith(502, /without a version number/));
    assert.equal(puts(calls).length, 0);
  });

  await t("edit_page on a draft: stays a draft at version 1 and returns the editor link; a draft answered as published is flagged", async () => {
    const draft = page({ status: "draft", version: { number: 1, createdAt: AT } });
    const links = { webui: "/spaces/ENG/pages/123/Runbook", editui: "/pages/resumedraft.action?draftId=123" };
    const calls = stub(confluence(draft, (b) => ({ json: { id: b.id, status: b.status, version: { number: 1 }, _links: links } })));
    const r: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 1, expectedLastModified: AT, operations: [{ op: "append", content: "x" }] });
    assert.deepEqual(puts(calls).map((x) => [x.body.status, x.body.version.number]), [["draft", 1]]);
    assert.equal(r.status, "draft"); assert.match(r.note, /unpublished draft.*cannot publish/);
    assert.equal(r.editUrl, "https://example.atlassian.net/wiki/pages/resumedraft.action?draftId=123");
    stub(confluence(draft, (b) => ({ json: { id: b.id, status: "current", version: { number: 2 } } })));
    const odd: any = await run("confluence_update_page", { pageId: "123", expectedVersion: 1, expectedLastModified: AT, body: "x" });
    assert.match(odd.note, /Confluence reports status "current"/);
  });

  await t("a blog post is read and saved through /blogposts", async () => {
    const calls = stub((method, url, body) => /\/wiki\/api\/v2\/pages\/\d+$/.test(url.pathname) ? { status: 404, json: { errors: [{ title: "Not found" }] } }
      : method === "GET" && /\/wiki\/api\/v2\/blogposts\/\d+$/.test(url.pathname) ? { json: page() } : confluence(page())(method, url, body));
    const r: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "append", content: "x" }] });
    assert.equal(r.ok, true);
    assert.deepEqual(puts(calls).map((x) => x.path), ["/wiki/api/v2/blogposts/123"]);
  });

  await t("edit_page: dryRun saves nothing", async () => {
    const calls = stub(confluence(page()));
    const r: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, dryRun: true, operations: [{ op: "append", content: "x" }] });
    assert.equal(r.ok, true); assert.equal(r.dryRun, true); assert.equal(r.baseVersion, 5);
    assert.equal(puts(calls).length, 0);
  });

  await t("edit_page: a save answered with anything but the saved page is reported as unknown, not as ok", async () => {
    for (const reply of [{ json: { id: "999", version: { number: 6 } } }, { json: { id: "123", version: { number: 5 } } }, { json: {} }, { text: HTML }]) {
      stub(confluence(page(), () => reply));
      await assert.rejects(run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "append", content: "x" }] }),
        (e: any) => e instanceof AtlassianError && e.status === 502 && /not known whether/.test(e.guidance));
    }
  });

  // ---------- update ----------
  await t("update_page: body or title, and expectedVersion, are required; an empty body is refused; it cannot publish", async () => {
    const calls = stub(confluence(page()));
    await assert.rejects(run("confluence_update_page", { pageId: "123", body: "x" }), failsWith(400, /expectedVersion is required/));
    await assert.rejects(run("confluence_update_page", { pageId: "123", expectedVersion: 5 }), failsWith(400, /Provide body/));
    await assert.rejects(run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: 7 }), failsWith(400, /Provide body/));
    for (const body of ["", "  \n "]) // what a rename used to send: it saved an empty page and answered ok
      await assert.rejects(run("confluence_update_page", { pageId: "123", expectedVersion: 5, title: "New name", body }), failsWith(400, /body is empty/));
    await assert.rejects(run("confluence_update_page", { pageId: "123", expectedVersion: 5, publish: true }), failsWith(400, /cannot publish/));
    await assert.rejects(run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: "x", publish: true }), failsWith(400, /cannot publish/));
    assert.equal(calls.length, 0);
    const schema = TOOLS.find((x) => x.name === "confluence_update_page")!.inputSchema as any;
    assert.deepEqual(schema.required, ["pageId", "expectedVersion"]);
    assert.equal(schema.properties.publish, undefined);
  });

  await t("update_page: replaces a published page at version + 1; refuses a stale version", async () => {
    let calls = stub(confluence(page()));
    const r: any = await run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: "rewritten" });
    assert.deepEqual(puts(calls).map((x) => [x.body.status, x.body.version.number, x.body.body.value]), [["current", 6, "<p>rewritten</p>"]]);
    assert.equal(r.ok, true); assert.equal(r.version, 6); assert.equal(r.note, undefined);
    calls = stub(confluence(page({ version: { number: 6 } })));
    const stale: any = await run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: "rewritten" });
    assert.equal(stale.reason, "version_conflict");
    assert.equal(puts(calls).length, 0);
  });

  await t("update_page: a draft stays a draft at version 1", async () => {
    const calls = stub(confluence(page({ status: "draft", version: { number: 1, createdAt: AT } })));
    const r: any = await run("confluence_update_page", { pageId: "123", expectedVersion: 1, expectedLastModified: AT, body: "mine" });
    assert.deepEqual(puts(calls).map((x) => [x.body.status, x.body.version.number]), [["draft", 1]]);
    assert.equal(r.status, "draft"); assert.match(r.note, /cannot publish/);
  });

  await t("update_page: title without body renames the page and keeps its body", async () => {
    const calls = stub(confluence(page()));
    const r: any = await run("confluence_update_page", { pageId: "123", expectedVersion: 5, title: "Runbook 2027" });
    assert.deepEqual(puts(calls).map((x) => [x.body.title, x.body.version.number, x.body.body.value]), [["Runbook 2027", 6, page().body.storage.value]]);
    assert.equal(r.ok, true); assert.equal(r.title, "Runbook 2027"); assert.match(r.renamedOnly, /body is as it was/);
  });

  // ---------- what a write must not do without saying so ----------
  await t("a draft: the save time of the read is required and compared, because its version never moves", async () => {
    const SAVED = "2026-11-30T06:52:08.371Z"; // the draft was saved again after the read at AT
    const draft = page({ status: "draft", version: { number: 1, createdAt: SAVED } });
    for (const [name, input] of [["confluence_edit_page", { operations: [{ op: "append", content: "x" }] }], ["confluence_update_page", { body: "old text" }]] as const) {
      const calls = stub(confluence(draft));
      const none: any = await run(name, { pageId: "123", expectedVersion: 1, ...input });
      assert.equal(none.reason, "draft_needs_last_modified");
      const stale: any = await run(name, { pageId: "123", expectedVersion: 1, expectedLastModified: AT, ...input });
      assert.equal(stale.reason, "draft_changed"); assert.equal(stale.lastModified, SAVED);
      assert.equal(puts(calls).length, 0);
      const fresh: any = await run(name, { pageId: "123", expectedVersion: 1, expectedLastModified: SAVED, ...input });
      assert.equal(fresh.ok, true); assert.equal(puts(calls).length, 1);
    }
    stub(confluence(page()));
    assert.equal(((await run("confluence_get_page", { pageId: "123", format: "storage" })) as any).draftNote, undefined); // a published page needs no save time
  });

  await t("a page in the trash or the archive is not written (a save would restore it without the edit); a read says what it is", async () => {
    for (const status of ["trashed", "archived"]) {
      const calls = stub(confluence(page({ status })));
      const e: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "append", content: "x" }] });
      const u: any = await run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: "x" });
      assert.equal(e.reason, "not_editable"); assert.equal(u.reason, "not_editable"); assert.equal(e.status, status);
      assert.equal(puts(calls).length, 0);
      const g: any = await run("confluence_get_page", { pageId: "123", format: "storage" });
      assert.match(g.warning, status === "trashed" ? /in the trash/ : /archived/);
    }
  });

  /** A published page whose editor draft is answered for get-draft=true. */
  const withDraft = (pub: any, draft: any) => (method: string, url: URL, body: any): Reply =>
    method === "GET" && /\/pages\/\d+$/.test(url.pathname) && url.searchParams.get("get-draft") ? { json: draft } : confluence(pub)(method, url, body);
  const DRAFT_BODY = "<h1>A</h1><p>a</p><h1>New</h1><p>n</p><h1>B</h1><p>b</p><h1>C</h1><p>c</p>";

  await t("get_page draft=true of a published page is for reading only: it carries no version to base an edit on", async () => {
    stub(withDraft(page({ version: { number: 1 } }), page({ status: "draft", version: { number: 1 }, body: { storage: { value: DRAFT_BODY } } })));
    const d: any = await run("confluence_get_page", { pageId: "123", draft: true, outline: true });
    assert.equal(d.status, "draft"); assert.equal(d.version, undefined); assert.match(d.readOnly, /for reading only/);
    assert.deepEqual(d.outline.map((x: any) => x[2]), ["A", "New", "B", "C"]);
    // a draft that was never published is the page itself: it keeps its version and says how to edit it
    stub(confluence(page({ status: "draft", version: { number: 1, createdAt: AT } })));
    const own: any = await run("confluence_get_page", { pageId: "123", draft: true, outline: true });
    assert.equal(own.version, 1); assert.equal(own.readOnly, undefined); assert.equal(own.lastModified, AT); assert.match(own.draftNote, /expectedLastModified/);
  });

  await t("unpublished changes in the editor are reported on a read and on a write of the published page", async () => {
    const pub = page({ version: { number: 5, ncsStepVersion: "14" } });
    stub(withDraft(pub, page({ status: "draft", version: { number: 1, ncsStepVersion: "16" } })));
    const g: any = await run("confluence_get_page", { pageId: "123", format: "storage" });
    assert.match(g.unpublishedChanges, /not published yet/); assert.equal(g.version, 5);
    const e: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "append", content: "x" }] });
    assert.equal(e.ok, true); assert.match(e.unpublishedChanges, /can be overwritten/);
    assert.match(((await run("confluence_update_page", { pageId: "123", expectedVersion: 5, body: "x" })) as any).unpublishedChanges, /can be overwritten/);
    // nothing pending (same step), no draft answered, or a page nobody opened in the editor (no step on the published side): no note
    stub(withDraft(pub, page({ status: "draft", version: { number: 1, ncsStepVersion: "14" } })));
    assert.equal(((await run("confluence_get_page", { pageId: "123", format: "storage" })) as any).unpublishedChanges, undefined);
    stub(confluence(pub));
    assert.equal(((await run("confluence_get_page", { pageId: "123", format: "storage" })) as any).unpublishedChanges, undefined);
    stub(withDraft(page(), page({ status: "draft", version: { number: 1, ncsStepVersion: "1" } })));
    assert.equal(((await run("confluence_get_page", { pageId: "123", format: "storage" })) as any).unpublishedChanges, undefined);
  });

  await t("a link to another site is refused before anything is sent", async () => {
    const calls = stub(confluence(page()));
    for (const url of ["https://other-company.atlassian.net/wiki/spaces/X/pages/123/T", "https://wiki.company.local/pages/viewpage.action?pageId=123"]) {
      await assert.rejects(run("confluence_get_page", { url }), failsWith(400, /not on example.atlassian.net/));
      await assert.rejects(run("confluence_edit_page", { pageId: url, expectedVersion: 5, operations: [{ op: "append", content: "x" }] }), failsWith(400, /not on example.atlassian.net/));
    }
    assert.equal(calls.length, 0);
    assert.equal(((await run("confluence_get_page", { url: "https://example.atlassian.net/wiki/spaces/X/pages/123/T", format: "storage" })) as any).id, "123");
  });

  await t("resolve_link: a page id is taken from a link of this site only, so the refusal above cannot be walked around", async () => {
    const searched: string[] = [];
    const calls = stub((_m, url) => { searched.push(url.searchParams.get("cql") ?? ""); return { json: { results: [] } }; });
    for (const url of ["https://other-company.atlassian.net/wiki/spaces/X/pages/123/Some+Title", "https://other-company.atlassian.net/wiki/pages/viewpage.action?pageId=123",
      "https://wiki.company.local/pages/viewpage.action?pageId=123"]) { // the last one: a Data Center site that is not in legacyDcUrls
      const r: any = await run("atlassian_resolve_link", { url });
      assert.equal(r.pageId, undefined, url); assert.equal(r.found, false); assert.equal(r.oldPageId, "123");
      assert.match(r.guidance, /not on example.atlassian.net/);
    }
    assert.equal(calls.length, 0);
    // with a title it is looked up on this site by title, never by the number in the link
    const byTitle: any = await run("atlassian_resolve_link", { url: "https://other-company.atlassian.net/wiki/spaces/X/pages/123/T", title: "Runbook" });
    assert.equal(byTitle.pageId, undefined); assert.equal(byTitle.found, false); assert.match(searched[0], /^title = "Runbook"/);
    // links of this site keep working
    assert.equal(((await run("atlassian_resolve_link", { url: "https://example.atlassian.net/wiki/spaces/X/pages/123/T" })) as any).pageId, "123");
    assert.equal(((await run("atlassian_resolve_link", { url: "https://example.atlassian.net/wiki/pages/viewpage.action?pageId=123" })) as any).pageId, "123");
  });

  await t("edit_page: says what a rewrite removed and which matches of replace-all were left alone", async () => {
    const rich = page({ body: { storage: { value: `<h1>A</h1><p>v1 <ac:image><ri:attachment ri:filename="shot-v1.png" /></ac:image></p><h2>Sub</h2><p>s</p><h1>B</h1><p>v1</p>` } } });
    let calls = stub(confluence(rich));
    const r: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "replace_section", section: "A", content: "plain text" }] });
    assert.deepEqual(r.removed, { elements: { images: 1 }, headings: ["Sub"] }); assert.match(r.removedNote, /markdown/);
    calls = stub(confluence(rich));
    const all: any = await run("confluence_edit_page", { pageId: "123", expectedVersion: 5, operations: [{ op: "replace_text", find: "v1", replace: "v2", all: true }] });
    assert.deepEqual(all.skipped, [{ find: "v1", insideTags: 1 }]); assert.equal(all.removed, undefined);
    const saved: string = puts(calls)[0].body.body.value;
    assert.ok(saved.includes('ri:filename="shot-v1.png"') && saved.includes("<p>v2 ") && saved.endsWith("<p>v2</p>"));
  });

  await t("copy_page: section ids in operations are those of the source page, also after keepSections renumbers the copy", async () => {
    const SRC = "<h1>Intro</h1><p>i</p><h1>Design</h1><p>d</p><h2>API</h2><p>api</p><h2>DB</h2><p>db</p><h1>Budget</h1><p>b</p><h1>Risks</h1><p>r</p>";
    const calls = stub((method, url, body) => method === "POST" && url.pathname.endsWith("/copy")
      ? { json: { id: "901", title: body.pageTitle, version: { number: 1 } } }
      : url.pathname.endsWith("/attachments") ? { json: { results: [] } } : confluence(page({ parentId: "1", body: { storage: { value: SRC } } }))(method, url, body));
    const copies = () => calls.filter((x) => x.path.endsWith("/copy"));
    // source: s1 Intro, s2 Design, s3 API, s4 DB, s5 Budget, s6 Risks. Kept: Design (with API and DB) and Risks.
    const r: any = await run("confluence_copy_page", { pageId: "123", keepSections: ["s2", "s6"],
      operations: [{ op: "delete_section", section: "s3" }, { op: "append_to_section", section: "s6", content: "more" }] });
    assert.equal(r.ok, true);
    assert.equal(copies()[0].body.body.storage.value, "<h1>Design</h1><p>d</p><h2>DB</h2><p>db</p><h1>Risks</h1><p>r</p><p>more</p>");
    const out: any = await run("confluence_copy_page", { pageId: "123", keepSections: ["s2", "s6"], operations: [{ op: "delete_section", section: "s5" }] });
    assert.equal(out.reason, "edit_failed"); assert.match(out.guidance, /section s5 of the source page is not among the kept sections/);
    assert.equal(copies().length, 1);
  });

  await t("get_comments: a reply to a reply is read too", async () => {
    const cm = (id: string, text: string) => ({ id, version: { authorId: "u1", createdAt: AT }, body: { storage: { value: `<p>${text}</p>` } } });
    const kids: Record<string, any[]> = { "10": [cm("11", "reply")], "11": [cm("12", "reply to the reply")], "12": [] };
    stub((method, url, body) => {
      const m = url.pathname.match(/\/footer-comments\/(\d+)\/children$/);
      if (m) return { json: { results: kids[m[1]] ?? [] } };
      if (url.pathname.endsWith("/footer-comments")) return { json: { results: [cm("10", "top")] } };
      if (url.pathname.endsWith("/inline-comments")) return { json: { results: [] } };
      if (url.pathname.endsWith("/users-bulk")) return { json: { results: [{ accountId: "u1", displayName: "Ann" }] } };
      return confluence(page())(method, url, body);
    });
    const r: any = await run("confluence_get_comments", { pageId: "123" });
    assert.equal(r.comments[0].replies[0].body, "reply");
    assert.equal(r.comments[0].replies[0].replies[0].body, "reply to the reply");
    assert.equal(r.repliesTruncated, undefined);
  });

  await t("comments: a task list and a code block are read as such; a markdown task list is saved as tasks with ids", async () => {
    const stored = `<p>Please:</p><ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>review</ac:task-body></ac:task>` +
      `<ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>sign <strong>off</strong></ac:task-body></ac:task></ac:task-list>` +
      `<ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[rm -rf build/* && a_b < c]]></ac:plain-text-body></ac:structured-macro>`;
    const calls = stub((method, url, body) => {
      if (method === "POST" && url.pathname.endsWith("/footer-comments")) return { json: { id: "20" } };
      if (url.pathname.endsWith("/footer-comments")) return { json: { results: [{ id: "10", version: { authorId: "u1", createdAt: AT }, body: { storage: { value: stored } } }] } };
      if (url.pathname.endsWith("/inline-comments") || url.pathname.endsWith("/children")) return { json: { results: [] } };
      if (url.pathname.endsWith("/users-bulk")) return { json: { results: [] } };
      return confluence(page())(method, url, body);
    });
    const r: any = await run("confluence_get_comments", { pageId: "123" });
    assert.equal(r.comments[0].body, "Please:\n\n- [x] review\n- [ ] sign **off**\n\n```bash\nrm -rf build/* && a_b < c\n```");
    await run("confluence_add_comment", { pageId: "123", body: "- [x] review\n- [ ] sign off" });
    assert.equal(calls.find((x) => x.method === "POST" && x.path.endsWith("/footer-comments"))!.body.body.value,
      "<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>review</ac:task-body></ac:task>" +
      "<ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>sign off</ac:task-body></ac:task></ac:task-list>");
  });

  // ---------- create ----------
  await t("create_page: always an unpublished draft; live docs are refused", async () => {
    const calls = stub(confluence(page()));
    for (const extra of [{}, { draft: false }, { draft: true }]) {
      const r: any = await run("confluence_create_page", { spaceKey: "ENG", title: "T", body: "hello", ...extra });
      assert.equal(r.ok, true); assert.equal(r.status, "draft"); assert.match(r.note, /unpublished draft/);
      assert.equal(r.url, "https://example.atlassian.net/wiki/spaces/ENG/pages/900/T");
      assert.equal(r.editUrl, "https://example.atlassian.net/wiki/pages/resumedraft.action?draftId=900");
    }
    const posts = calls.filter((x) => x.method === "POST");
    assert.equal(posts.length, 3);
    for (const x of posts) assert.deepEqual(x.body, { spaceId: "9", title: "T", status: "draft", body: { representation: "storage", value: "<p>hello</p>" } });
    const before = calls.length;
    await assert.rejects(run("confluence_create_page", { spaceKey: "ENG", title: "T", body: "hello", liveDoc: true }), failsWith(400, /cannot create a live doc/));
    assert.equal(calls.length, before);
    const props = (TOOLS.find((x) => x.name === "confluence_create_page")!.inputSchema as any).properties;
    assert.equal(props.draft, undefined); assert.equal(props.liveDoc, undefined);
  });

  console.log(`${n} tests passed`);
}
main().catch((e) => { console.error(e); process.exit(1); });
