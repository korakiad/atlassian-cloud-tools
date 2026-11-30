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

// Struck-out text means "no longer valid": without the marks it reads as if it still applied.
td.addRule("strikethrough", {
  filter: (node: any) => /^(S|DEL|STRIKE)$/.test(node.nodeName) ||
    (node.nodeName === "SPAN" && /line-through/i.test(node.getAttribute("style") ?? "")),
  replacement: (content) => (content.trim() ? `~~${content.trim()}~~` : ""),
});
td.addRule("supSub", {
  filter: ["sup", "sub"],
  replacement: (content, node: any) => { const t = node.nodeName.toLowerCase(); return content ? `<${t}>${content}</${t}>` : ""; },
});
// A Confluence code block arrives as <pre> without <code>: turndown would escape it as prose (MAX\_CONN, build/\*).
td.addRule("confluenceCode", {
  filter: (node: any) => node.nodeName === "PRE" && node.firstChild?.nodeName !== "CODE",
  replacement: (_c, node: any) => {
    const code = String(node.textContent ?? "").replace(/\n+$/, "");
    const lang = (node.getAttribute("data-syntaxhighlighter-params") ?? "").match(/brush:\s*([\w#+-]+)/)?.[1] ?? "";
    const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `\n\n${fence}${lang === "plain" || lang === "text" ? "" : lang}\n${code}\n${fence}\n\n`;
  },
});
// Task list items: keep whether the task is done.
td.addRule("confluenceTask", {
  filter: (node: any) => node.nodeName === "LI" && node.hasAttribute("data-inline-task-id"),
  replacement: (content, node: any) => {
    const done = /(^|\s)checked(\s|$)/.test(node.getAttribute("class") ?? "");
    const text = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n    ");
    return `- [${done ? "x" : " "}] ${text}${node.nextSibling && !/\n$/.test(text) ? "\n" : ""}`;
  },
});
// A Jira issue macro is filled in by the browser; the render only has a placeholder ("Getting issue details... STATUS").
td.addRule("jiraIssueMacro", {
  filter: (node: any) => node.nodeName === "SPAN" && node.hasAttribute("data-jira-key"),
  replacement: (_c, node: any) => {
    const key = node.getAttribute("data-jira-key");
    const href = node.querySelector?.("a")?.getAttribute("href");
    return `${href ? `[${key}](${href})` : key} [Jira issue: summary and status are not part of the page, read them with jira_get_issue]`;
  },
});
td.addRule("table", {
  filter: "table",
  replacement: (_c, node: any) => `\n\n${tableToMarkdown(node)}\n\n`,
});

const kids = (node: any, names: string[]): any[] => Array.from(node.childNodes ?? []).filter((n: any) => names.includes(n.nodeName));

/** A table as a GFM pipe table. Without this every cell becomes a paragraph of its own and rows and columns are lost.
 *  A merged cell is repeated in every row / column it covers, so each row can be read on its own. */
function tableToMarkdown(table: any): string {
  const trs = [...kids(table, ["TR"]), ...kids(table, ["THEAD", "TBODY", "TFOOT"]).flatMap((s) => kids(s, ["TR"]))];
  const grid: string[][] = [], header: boolean[] = [];
  let merged = false;
  trs.forEach((tr, r) => {
    const row = (grid[r] ??= []);
    const cells = kids(tr, ["TD", "TH"]);
    header[r] = cells.length > 0 && cells.every((x) => x.nodeName === "TH");
    let col = 0;
    for (const cell of cells) {
      while (row[col] !== undefined) col++;
      let text = htmlToMarkdown(cell.innerHTML).replace(/\|/g, "\\|").replace(/\n+/g, "<br>");
      if (cell.nodeName === "TH" && !header[r] && text) text = `**${text}**`;
      const span = (name: string) => Math.max(1, Math.min(Number(cell.getAttribute(name)) || 1, 1000));
      const rows = span("rowspan"), cols = span("colspan");
      if (rows > 1 || cols > 1) merged = true;
      for (let dr = 0; dr < rows && r + dr < trs.length; dr++)
        for (let dc = 0; dc < cols; dc++) (grid[r + dr] ??= [])[col + dc] = text;
      col += cols;
    }
  });
  const width = Math.max(0, ...grid.map((row) => row.length));
  if (!width) return "";
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, k) => row[k] ?? "").join(" | ")} |`;
  const body = header[0] ? grid.slice(1) : grid;
  return [line(header[0] ? grid[0] : []), line(Array(width).fill("---")), ...body.map(line),
    ...(merged ? ["", "(This table has merged cells: a merged cell is repeated in every row / column it covers.)"] : [])].join("\n");
}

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
