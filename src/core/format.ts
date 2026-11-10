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

/** Serialize a tool result and keep it under maxChars so it does not flood the model context. */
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
