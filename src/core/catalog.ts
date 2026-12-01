// The catalog: operations that are not tools of their own. As in Atlassian's MCP server, an agent finds one with `discover`
// and runs it with the execute tool of its tier: executeRead (no confirmation), executeWrite or executeDestructive (the user is asked).
import type { AtlassianClient } from "./client";
import { CONFLUENCE_OPERATIONS } from "./confluence";
import { formatGuide, GUIDE_KEYS } from "./guide";
import { JIRA_OPERATIONS } from "./jira";
import { O, S, bad, inp, obj, type Operation, type ToolDef } from "./types";

const SYSTEM_OPERATIONS: Operation[] = [
  {
    name: "getContentFormatGuide", product: "system", tier: "read",
    description: "The guide to the HTML format of Confluence and Jira bodies: which elements and attributes exist, how to edit a page by node id, and the rules. Read it once per task before writing a body or an edit.",
    inputs: [inp("toolName", "string", `What you are about to do: ${GUIDE_KEYS.join(", ")}`, true)],
    async run(_c, i) {
      const g = formatGuide(i.toolName);
      if (!g) throw bad(`No guide for ${JSON.stringify(i.toolName)}.`, `Use one of: ${GUIDE_KEYS.join(", ")}.`);
      return { toolName: g.toolName, body: g.body };
    },
  },
];

export const OPERATIONS: Operation[] = [...SYSTEM_OPERATIONS, ...CONFLUENCE_OPERATIONS, ...JIRA_OPERATIONS];

const EXECUTE: Record<Operation["tier"], string> = { read: "executeRead", write: "executeWrite", destructive: "executeDestructive" };
const words = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
const STOP = new Set(["the", "of", "to", "in", "on", "for", "and", "or", "an", "with", "from", "by", "is", "it", "my", "me"]);

/** Operations ranked by how many words of the query their name and description hold (a word of the name counts more). */
export function findOperations(query: string): Operation[] {
  const q = words(query).filter((w) => !STOP.has(w));
  const scored = OPERATIONS.map((op) => {
    const name = new Set(words(op.name)), text = new Set(words(op.description));
    const stem = (w: string) => w.replace(/(ies|es|s)$/, "");
    const has = (set: Set<string>, w: string) => set.has(w) || [...set].some((x) => stem(x) === stem(w));
    return { op, score: q.reduce((n, w) => n + (has(name, w) ? 3 : has(text, w) ? 1 : 0), 0) };
  });
  return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).map((x) => x.op);
}

const describeOp = (op: Operation) => ({ name: op.name, description: op.description, product: op.product, executeTool: EXECUTE[op.tier],
  executeCall: `${EXECUTE[op.tier]}({ name: "${op.name}", inputs })`, inputs: op.inputs });

function operation(name: unknown, tier: Operation["tier"]): Operation {
  const op = OPERATIONS.find((o) => o.name === name);
  if (!op) throw bad(`There is no operation named ${JSON.stringify(name)}.`, "Find the operation with discover and copy its name exactly.");
  if (op.tier !== tier) throw bad(`${op.name} is a ${op.tier} operation: run it with ${EXECUTE[op.tier]}, not ${EXECUTE[tier]}.`);
  return op;
}

function checkInputs(op: Operation, inputs: any) {
  if (inputs !== undefined && (typeof inputs !== "object" || inputs === null || Array.isArray(inputs))) throw bad("inputs must be an object.");
  const known = new Set(op.inputs.map((x) => x.name));
  const camel = (s: string) => s.replace(/[-_]([a-z])/g, (_, ch) => ch.toUpperCase());
  const given = Object.keys(inputs ?? {}).filter((k) => k !== "cloudId");
  const unknown = given.filter((k) => !known.has(k) && ![...known].some((n) => camel(n) === camel(k)));
  if (unknown.length) throw bad(`${op.name} has no input named ${unknown.join(", ")}.`, `Its inputs are: ${op.inputs.map((x) => x.name + (x.required ? " (required)" : "")).join(", ") || "none"}.`);
  const missing = op.inputs.filter((x) => x.required && !given.some((k) => camel(k) === camel(x.name) && inputs[k] !== undefined && inputs[k] !== null && inputs[k] !== ""));
  if (missing.length) throw bad(`${op.name} needs ${missing.map((x) => x.name).join(", ")}.`, `Its inputs are: ${op.inputs.map((x) => `${x.name}${x.required ? " (required)" : ""}: ${x.description}`).join("; ")}.`);
}

const executeTool = (tier: Operation["tier"], displayName: string, what: string): ToolDef => ({
  name: EXECUTE[tier], displayName, toolReferenceName: EXECUTE[tier], readOnly: tier === "read",
  modelDescription: `Run ${what} Atlassian operation by name. Only use an operation name from discover results: never guess one. ` +
    "Pass the operation's parameters in inputs, with the input names exactly as discover shows them. " +
    (tier === "read" ? "The format guide for writing bodies is an operation too: name=getContentFormatGuide, inputs={toolName}." : "The user is asked to confirm before it runs."),
  inputSchema: obj({ name: S("Operation name, from discover"), inputs: O("The operation's parameters, as a flat object") }, ["name"]),
  describe: (i) => {
    const op = OPERATIONS.find((o) => o.name === i?.name);
    return op?.describe?.(i.inputs ?? {}) ?? `${i?.name} ${JSON.stringify(i?.inputs ?? {}).slice(0, 600)}`;
  },
  async run(c: AtlassianClient, i, signal) {
    const op = operation(i?.name, tier);
    checkInputs(op, i.inputs);
    return op.run(c, i.inputs ?? {}, signal);
  },
});

/** primary: the registered tools, so discover can point to them instead of to an operation. */
export function catalogTools(primary: () => ToolDef[]): ToolDef[] {
  const discover: ToolDef = {
    name: "discover", displayName: "Atlassian: Find an operation", toolReferenceName: "discover", readOnly: true,
    modelDescription: `Find Atlassian operations that are not tools of their own (${OPERATIONS.length} operations for Confluence and Jira: comments, attachments, versions, labels, the page tree, spaces, tasks, ` +
      "moving and copying pages, Jira transitions, users, projects, issue types, fields, and the content format guide). Describe what you want to do as a verb plus the object and the product " +
      "(\"list confluence comments\", \"upload attachment\", \"jira transitions\"). Returns up to 5 matches with the exact name, the inputs, and the execute tool to run it with; further matches by name only.",
    inputSchema: obj({ query: S("What you want to do, e.g. \"reply to a confluence comment\"") }, ["query"]),
    describe: (i) => `Find Atlassian operation: ${i.query}`,
    async run(_c, i) {
      const query = String(i.query ?? "");
      const found = findOperations(query);
      const tools = primary().filter((t) => words(query).some((w) => words(t.name).includes(w))).map((t) => ({ name: t.name, description: t.modelDescription.split(". ")[0] + ".", availableAsPrimaryTool: true }));
      return { results: found.slice(0, 5).map(describeOp),
        ...(found.length > 5 ? { alsoMatched: found.slice(5, 25).map((op) => ({ name: op.name, summary: op.description.split(". ")[0] })) } : {}),
        ...(tools.length ? { primaryTools: tools } : {}),
        ...(!found.length ? { guidance: "Nothing matched. Use the product's own noun (page, comment, attachment, space, issue, transition). All operations: " + OPERATIONS.map((o) => o.name).join(", ") } : {}),
        totalCatalogSize: OPERATIONS.length };
    },
  };
  return [discover, executeTool("read", "Atlassian: Run a read operation", "a read-only"), executeTool("write", "Atlassian: Run a write operation", "a write (creates or updates data)"),
    executeTool("destructive", "Atlassian: Run a destructive operation", "a destructive (removes or undoes data)")];
}
