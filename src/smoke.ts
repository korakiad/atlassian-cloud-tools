// Node-only smoke test of the core tools against a real site (no VS Code needed).
// Credentials: env ATL_SITE, ATL_CRED_FILE (one line "email:token"). Write tools run only with SMOKE_WRITE=1.
import { readFileSync } from "fs";
import { AtlassianClient, AtlassianError } from "./core/client";
import { toResultText } from "./core/format";
import { TOOLS } from "./core/tools";

async function main() {
  const site = process.env.ATL_SITE!;
  const [email, ...rest] = readFileSync(process.env.ATL_CRED_FILE!, "utf8").replace(/^﻿/, "").trim().split(":");
  const c = new AtlassianClient({ siteUrl: site, email, apiToken: rest.join(":"), legacyDcUrls: ["https://wiki.legacy.example", "https://jira.legacy.example"] });
  const cases: Array<[string, any]> = JSON.parse(process.env.SMOKE_CASES ?? "[]");
  let fail = 0;
  for (const [name, input] of cases) {
    const t = TOOLS.find((x) => x.name === name);
    if (!t) { console.log(`?? unknown tool ${name}`); fail++; continue; }
    if (!t.readOnly && process.env.SMOKE_WRITE !== "1" && input?.dryRun !== true) { console.log(`-- skip write tool ${name}`); continue; }
    try {
      const out = toResultText(await t.run(c, input), 1200);
      console.log(`OK ${name} ${JSON.stringify(input)}\n${out}\n`);
    } catch (e) {
      const m = e instanceof AtlassianError ? `${e.status} ${e.message} | ${e.guidance}` : String(e);
      console.log(`ERR ${name} ${JSON.stringify(input)} -> ${m}\n`);
      if (!(e instanceof AtlassianError && JSON.stringify(input).includes("EXPECT_ERR"))) fail++;
    }
  }
  console.log(fail ? `${fail} unexpected failure(s)` : "all cases passed");
  process.exitCode = fail ? 1 : 0;
}
main();
