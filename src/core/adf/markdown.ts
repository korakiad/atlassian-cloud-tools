// Markdown is the format for plain text only. Reading as markdown says what it could not carry; writing markdown over content
// that holds more than markdown can carry is refused by the caller. HTML is the format that keeps everything.
import { Marked } from "marked";
import TurndownService from "turndown";
import type { AdfNode } from "./schema";
import { adfToHtml } from "./toHtml";
import { htmlToAdf, type ParseResult } from "./fromHtml";

const MD_NODES = new Set(["doc", "paragraph", "text", "heading", "bulletList", "orderedList", "listItem", "blockquote", "codeBlock", "rule", "hardBreak",
  "table", "tableRow", "tableCell", "tableHeader", "taskList", "taskItem"]);
const MD_MARKS = new Set(["strong", "em", "strike", "code", "link"]);

/** The kinds of content in this document that markdown cannot carry (node and mark types, by their ADF names). Empty = nothing is lost.
 *  Decided by a list of what markdown can carry, so a kind nobody thought of counts as lost. */
export function lostInMarkdown(doc: AdfNode): string[] {
  const lost = new Set<string>();
  const walk = (n: AdfNode) => {
    if (!MD_NODES.has(n.type)) lost.add(n.type);
    for (const m of n.marks ?? []) if (!MD_MARKS.has(m.type)) lost.add(m.type);
    if ((n.type === "tableCell" || n.type === "tableHeader") && ((n.attrs?.colspan ?? 1) > 1 || (n.attrs?.rowspan ?? 1) > 1)) lost.add("mergedCells");
    (n.content ?? []).forEach(walk);
  };
  walk(doc);
  return [...lost].sort();
}

const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
const attrOf = (node: any, name: string): string => node.getAttribute?.(name) ?? "";
const typed = (...types: string[]) => (node: any) => types.includes(attrOf(node, "data-type"));
td.addRule("strike", { filter: ["s", "del"] as any, replacement: (c) => (c.trim() ? `~~${c.trim()}~~` : "") });
td.addRule("supSub", { filter: ["sup", "sub"], replacement: (c, node: any) => { const t = node.nodeName.toLowerCase(); return c ? `<${t}>${c}</${t}>` : ""; } });
td.addRule("checkbox", { filter: "input", replacement: () => "" });
td.addRule("task", {
  filter: typed("task-item", "block-task-item"),
  replacement: (content, node: any) => {
    const box = Array.from(node.childNodes ?? []).find((c: any) => c.nodeName === "INPUT") as any;
    const text = content.replace(/^\s+/, "").replace(/\n+$/, "").replace(/\n/g, "\n    ");
    return `- [${box?.hasAttribute?.("checked") ? "x" : " "}] ${text}\n`;
  },
});
td.addRule("decision", { filter: typed("decision-item"), replacement: (c, node: any) => `- ${attrOf(node, "data-state") === "DECIDED" ? "Decision" : "Undecided"}: ${c.trim()}\n` });
td.addRule("summary", { filter: "summary" as any, replacement: (c) => (c.trim() ? `**${c.trim()}**\n\n` : "") });
td.addRule("card", { filter: (node: any) => node.nodeName === "A" && node.hasAttribute("data-card-appearance"), replacement: (_c, node: any) => `<${attrOf(node, "href")}>` });
td.addRule("embed", { filter: "iframe" as any, replacement: (_c, node: any) => `<${attrOf(node, "src")}>` });
td.addRule("media", { filter: typed("media", "media-inline"), replacement: (_c, node: any) => `[attachment: ${attrOf(node, "data-alt") || attrOf(node, "data-id") || attrOf(node, "data-media-id")}]` });
td.addRule("macro", { filter: typed("extension", "inline-extension"), replacement: (c, node: any) => `[macro: ${attrOf(node, "data-extension-key")}${c.trim() ? ` ${c.trim()}` : ""}]` });
td.addRule("raw", { filter: typed("adf-node"), replacement: () => "[content that only the HTML format can show]" });
td.addRule("table", { filter: "table", replacement: (_c, node: any) => `\n\n${tableToMarkdown(node)}\n\n` });

const kidsOf = (node: any, names: string[]): any[] => Array.from(node.childNodes ?? []).filter((n: any) => names.includes(n.nodeName));

/** A table as a GFM pipe table. A merged cell is repeated in every row / column it covers, so each row can be read on its own. */
function tableToMarkdown(table: any): string {
  const trs = [...kidsOf(table, ["TR"]), ...kidsOf(table, ["THEAD", "TBODY", "TFOOT"]).flatMap((s) => kidsOf(s, ["TR"]))];
  const grid: string[][] = [], header: boolean[] = [];
  let merged = false;
  trs.forEach((tr, r) => {
    const row = (grid[r] ??= []);
    const cells = kidsOf(tr, ["TD", "TH"]);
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

export function adfToMarkdown(doc: AdfNode): { markdown: string; lostFeatures: string[] } {
  return { markdown: htmlToMarkdown(adfToHtml(doc, { noIds: true }).html), lostFeatures: lostInMarkdown(doc) };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// HTML written inside markdown is text, not markup: "Press <Enter>" has to stay readable. Rich content is written as HTML instead.
const md = new Marked({ gfm: true, async: false, renderer: { html: (token: any) => escapeHtml(String(token.text ?? token.raw ?? "")) } });

export function markdownToAdf(markdown: string): ParseResult {
  const r = htmlToAdf(md.parse(markdown) as string, "doc");
  // marked ends every code block with a line break that is not part of the code.
  const walk = (n: AdfNode) => {
    if (n.type === "codeBlock" && n.content?.[0]?.text?.endsWith("\n")) {
      n.content[0].text = n.content[0].text.slice(0, -1);
      if (!n.content[0].text) delete n.content;
    }
    (n.content ?? []).forEach(walk);
  };
  r.nodes.forEach(walk);
  return r;
}
