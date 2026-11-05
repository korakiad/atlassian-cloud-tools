// Measures how big the outline result is for a given page and whether it fits the model result limit.
import { readFileSync } from "fs";
import { AtlassianClient } from "../src/core/client";
import { TOOLS } from "../src/core/tools";
import { toResultText } from "../src/core/format";

const [email, ...rest] = readFileSync(process.env.ATL_CRED_FILE!, "utf8").replace(/^﻿/, "").trim().split(":");
const c = new AtlassianClient({ siteUrl: process.env.ATL_SITE!, email, apiToken: rest.join(":") });

(async () => {
  const t = TOOLS.find((x) => x.name === "confluence_get_page")!;
  const input = JSON.parse(process.argv[3] ?? "{}");
  const t0 = Date.now();
  const r: any = await t.run(c, { pageId: process.argv[2], outline: true, ...input });
  const raw = JSON.stringify(r).length, txt = toResultText(r, 20000);
  console.log(`outline call ${Date.now() - t0} ms; headings=${r.outline?.length}; raw JSON=${raw} chars; sent to model=${txt.length} chars; truncated=${txt.includes("truncated")}`);
  console.log("head:", txt.slice(0, 200));
  console.log("tail:", txt.slice(-200));
})();
