// Tag the current version and publish a GitHub release with the .vsix attached.
//   npm run release                 notes = commit subjects since the previous tag
//   npm run release -- notes.md     notes from a file
// Needs the GitHub CLI (gh) logged in with push access. Bump the version first (npm version X.Y.Z --no-git-tag-version) and commit.
import { execSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";

const sh = (cmd, opts = {}) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts }).trim();
const run = (cmd) => execSync(cmd, { stdio: "inherit" });
const fail = (msg) => { console.error(`release: ${msg}`); process.exit(1); };

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
const tag = `v${version}`, vsix = `${name}-${version}.vsix`;

const quiet = { stdio: ["ignore", "pipe", "ignore"] };
// content changes only: the build rewrites package.json with LF, which git status flags on a CRLF checkout although nothing changed
const dirty = () => sh("git diff HEAD --stat", quiet) || sh("git ls-files --others --exclude-standard", quiet);

if (dirty()) fail("working tree is not clean; commit or stash first.");
if (sh("git branch --show-current") !== "main") fail("release from main.");
if (sh(`git tag -l ${tag}`)) fail(`tag ${tag} already exists; bump the version in package.json first.`);

run("npm run typecheck");
run("npm test");
run("npm run package"); // build + vsce package -> the .vsix
if (!existsSync(vsix)) fail(`${vsix} was not produced.`);
// the build rewrites package.json; it must come out identical, or the tag would not match the package
if (dirty()) fail("the build changed tracked files; commit them and run again.");

let notesFile = process.argv[2];
if (notesFile && !existsSync(notesFile)) fail(`notes file ${notesFile} not found.`);
if (!notesFile) {
  let prev = "";
  try { prev = sh("git describe --tags --abbrev=0", quiet); } catch { /* first release: no tag yet */ }
  const log = sh(`git log ${prev ? `${prev}..HEAD` : "HEAD"} --no-merges --format="- %s"`);
  mkdirSync("dist", { recursive: true });
  notesFile = "dist/release-notes.md";
  writeFileSync(notesFile, `${log}\n\nInstall: download \`${vsix}\` below, then in VS Code: Extensions → … → Install from VSIX…\n`);
}

run(`git tag -a ${tag} -m "${name} ${version}"`);
run("git push origin main");
run(`git push origin ${tag}`);
run(`gh release create ${tag} "${vsix}" --title "${tag}" --notes-file "${notesFile}" --verify-tag`);
console.log(`released ${tag} with ${vsix}`);
