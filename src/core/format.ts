import TurndownService from "turndown";

const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
// Confluence/Jira rendered HTML noise
td.remove(["script", "style"]);
td.addRule("confluenceImages", {
  filter: "img",
  replacement: (_c, node: any) => {
    const alt = node.getAttribute("alt") || node.getAttribute("data-linked-resource-default-alias") || node.getAttribute("title") || "image";
    return `[image: ${alt}]`;
  },
});

export function htmlToMarkdown(html: string | undefined | null): string {
  if (!html) return "";
  return td.turndown(html).replace(/\n{3,}/g, "\n\n").trim();
}

/** Above this size Copilot saves a tool result part to a file (chat.agent.largeToolResultsToDisk, 8 KB) and reads it with read_file. */
const INLINE_MAX = 8000;
const LIFT_MIN = 2000;

/** Serialize a tool result in full, as one or two text parts.
 *  A large result has its longest top-level text (a page body, a description) moved to a part of its own, as plain text:
 *  the client's file reader works by line, and inside JSON that text would be a single line.
 *  At most one text is moved, because Copilot keeps only one text file per tool call.
 *  maxChars > 0 brings back the old behaviour: one part, cut to that size. */
export function toResultParts(value: unknown, maxChars = 0): string[] {
  if (maxChars > 0) return [toResultText(value, maxChars)];
  const json = JSON.stringify(value);
  if (json.length <= INLINE_MAX || !value || typeof value !== "object" || Array.isArray(value)) return [json];
  const texts = Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string");
  const [key, text] = texts.sort((a, b) => b[1].length - a[1].length)[0] ?? [];
  if (key === undefined || text === undefined || text.length < LIFT_MIN) return [json];
  return [JSON.stringify({ ...value, [key]: `[${text.length} chars: the text that follows this JSON]` }), text];
}

/** Serialize a tool result and cut it to maxChars. The cut text cannot be read further: use toResultParts for results sent to the model. */
export function toResultText(value: unknown, maxChars = 20000): string {
  let s = JSON.stringify(value); // compact: saves model tokens
  if (s.length <= maxChars) return s;
  // Truncate the biggest string fields first (bodies/descriptions), then hard-cut.
  const shrink = (v: any, limit: number): any => {
    if (typeof v === "string") return v.length > limit ? v.slice(0, limit) + `…[truncated ${v.length - limit} chars]` : v;
    if (Array.isArray(v)) return v.map((x) => shrink(x, limit));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x, limit)]));
    return v;
  };
  for (const limit of [4000, 1500, 500]) {
    s = JSON.stringify(shrink(value, limit));
    if (s.length <= maxChars) return s;
  }
  return s.slice(0, maxChars) + "\n…[result truncated; narrow the query or request fewer items]";
}
