// Bundles the extension + smoke test, and regenerates contributes.languageModelTools from src/core/tools.ts.
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { createRequire } from "module";

const common = { bundle: true, platform: "node", format: "cjs", target: "node20", sourcemap: false, logLevel: "warning" };
mkdirSync("dist", { recursive: true });
await build({ ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] });
await build({ ...common, entryPoints: ["src/smoke.ts"], outfile: "dist/smoke.js" });
await build({ ...common, entryPoints: ["src/core/tools.ts"], outfile: "dist/tools-meta.cjs" });

const { TOOLS } = createRequire(import.meta.url)("../dist/tools-meta.cjs");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
pkg.contributes.languageModelTools = TOOLS.map((t) => ({
  name: t.name,
  displayName: t.displayName,
  toolReferenceName: t.toolReferenceName,
  canBeReferencedInPrompt: true,
  icon: /jira/i.test(t.name) ? "$(issues)" : /confluence/i.test(t.name) ? "$(book)" : "$(link)",
  tags: [...new Set(["atlassian", /jira/i.test(t.name) ? "jira" : /confluence/i.test(t.name) ? "confluence" : "atlassian", t.readOnly ? "read" : "write"])],
  userDescription: t.displayName,
  modelDescription: t.modelDescription,
  inputSchema: t.inputSchema,
}));
writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
console.log(`built; ${TOOLS.length} tools written to package.json`);
