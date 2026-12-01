// The text of an ADF document as a reader sees it: for the summary, the outline and searching. Taken from the document tree,
// so a date, a status, an emoji or a mention reads as its text and nothing that is not shown (ids, macro parameters) leaks in.
import { INLINE_PARENTS, type AdfNode } from "./schema";
import { dateLabel } from "./toHtml";

export function nodeText(n: AdfNode): string {
  const a = n.attrs ?? {};
  switch (n.type) {
    case "text": return n.text ?? "";
    case "hardBreak": return "\n";
    case "mention": return typeof a.text === "string" && a.text ? a.text : "@" + String(a.id ?? "");
    case "emoji": return String(a.text ?? a.shortName ?? "");
    case "date": return dateLabel(a.timestamp);
    case "status": return String(a.text ?? "");
    case "inlineCard": case "blockCard": case "embedCard": return typeof a.url === "string" ? a.url : "";
    case "placeholder": case "media": case "mediaInline": return "";
    case "extension": case "inlineExtension": return typeof a.text === "string" ? a.text : "";
    case "expand": case "nestedExpand": return [typeof a.title === "string" ? a.title : "", ...(n.content ?? []).map(nodeText)].filter(Boolean).join("\n");
  }
  const parts = (n.content ?? []).map(nodeText);
  if (INLINE_PARENTS.has(n.type)) return parts.join("");
  return parts.filter((p) => p !== "").join(n.type === "tableRow" ? " | " : "\n");
}

export interface Heading { level: number; text: string; localId?: string }

/** Every heading of the document in order, wherever it sits (also inside a layout, a table or an expand). */
export function outline(doc: AdfNode): Heading[] {
  const out: Heading[] = [];
  const walk = (n: AdfNode) => {
    if (n.type === "heading") out.push({ level: Number(n.attrs?.level) || 1, text: nodeText(n).replace(/\s+/g, " ").trim(), ...(typeof n.attrs?.localId === "string" ? { localId: n.attrs.localId } : {}) });
    else (n.content ?? []).forEach(walk);
  };
  walk(doc);
  return out;
}

export function summary(doc: AdfNode, excerptChars = 300) {
  const text = nodeText(doc).replace(/\s+/g, " ").trim();
  return { excerpt: text.length > excerptChars ? text.slice(0, excerptChars).replace(/\s+\S*$/, "") + "…" : text,
    wordCount: text ? text.split(" ").length : 0, sectionCount: outline(doc).length };
}
