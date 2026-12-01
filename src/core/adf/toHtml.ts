// ADF → HTML. The HTML follows the format of Atlassian's own MCP server (same elements, data-type values and attribute names
// where those are known), so an agent reads and writes one format everywhere.
//
// A read never drops content: what the table in schema.ts does not describe is carried as raw JSON, and with verify on,
// every top-level node is converted back and compared with the original. A node that does not come back equal is sent as
// raw JSON in one piece (data-type="adf-node") and reported, instead of being sent in a form that lost something.
import { ATTRS, LINK, INLINE_PARENTS, NO_ID, NO_STORED_ID, num, sameNode, type AdfMark, type AdfNode, type AttrDef } from "./schema";
import { htmlToAdf } from "./fromHtml";

export interface ToHtmlOptions {
  /** Ids for nodes that have no stored localId (from ensureIds). */
  ids?: Map<AdfNode, string>;
  /** Convert every top-level node back and compare; send the ones that differ as raw JSON. */
  verify?: boolean;
  /** Leave out data-local-id (for text that is only read, such as the source of a markdown conversion). */
  noIds?: boolean;
}
export interface RawNode { localId?: string; type: string }

const ENT: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "\n": "&#10;", "\r": "&#13;", "\t": "&#9;" };
/** Text inside a paragraph. A line break or tab that is part of the text is written as a character reference,
 *  so it is not taken for the layout of the HTML source when it is read back. */
const escText = (s: string) => s.replace(/[&<>\n\r\t]/g, (c) => ENT[c]);
const escCode = (s: string) => s.replace(/[&<>\r]/g, (c) => ENT[c]);
/** name="value"; a value holding double quotes (JSON) is put in single quotes, which keeps it readable. */
function attr(name: string, value: string): string {
  return value.includes('"')
    ? ` ${name}='${value.replace(/[&<>'\n\r\t]/g, (c) => ENT[c])}'`
    : ` ${name}="${value.replace(/[&<>\n\r\t]/g, (c) => ENT[c])}"`;
}

interface Enc { id?: string; h: Record<string, string>; residual: Record<string, unknown>; absent: string[] }

function encode(table: Record<string, AttrDef>, n: AdfNode, o: ToHtmlOptions): Enc {
  const e: Enc = { h: {}, residual: {}, absent: [] };
  const attrs = n.attrs ?? {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    if (k === "localId") {
      if (typeof v === "string" && v !== "") { e.id = v; if (NO_STORED_ID.has(n.type)) e.residual[k] = v; } else e.residual[k] = v;
      continue;
    }
    const def = table[k];
    if (!def) { e.residual[k] = v; continue; }
    if (def.def !== undefined && v === def.def) continue;
    const s = def.codec.enc(v);
    if (s === undefined) e.residual[k] = v; else e.h[def.html] = s;
  }
  for (const [k, def] of Object.entries(table)) if (def.def !== undefined && attrs[k] === undefined) e.absent.push(k);
  e.id ??= o.ids?.get(n);
  if (o.noIds || NO_ID.has(n.type)) e.id = undefined;
  return e;
}

/** <tag …>: the id first, then data-type, the element's own attributes, and last what is carried as raw JSON. */
function open(tag: string, e: Enc, dataType?: string, extra: Record<string, string> = {}): string {
  let s = `<${tag}`;
  if (e.id !== undefined) s += attr("data-local-id", e.id);
  if (dataType) s += attr("data-type", dataType);
  for (const [k, v] of Object.entries(e.h)) if (!k.startsWith(":")) s += attr(k, v);
  for (const [k, v] of Object.entries(extra)) s += attr(k, v);
  if (Object.keys(e.residual).length) s += attr("data-adf-attrs", JSON.stringify(e.residual));
  if (e.absent.length) s += attr("data-adf-absent", e.absent.join(" "));
  return s + ">";
}

/** Marks of a block node (alignment, indentation, breakout) as attributes; anything else as raw JSON. */
function blockMarks(n: AdfNode): Record<string, string> {
  const m = n.marks;
  if (!m?.length) return {};
  if (m.length === 1) {
    const a = m[0].attrs ?? {}, keys = Object.keys(a);
    if (m[0].type === "alignment" && keys.length === 1 && (a.align === "center" || a.align === "end")) return { style: `text-align: ${a.align}` };
    if (m[0].type === "indentation" && keys.length === 1 && Number.isInteger(a.level) && a.level >= 1 && a.level <= 6) return { style: `margin-left: ${a.level * 30}px` };
    if (m[0].type === "breakout" && (a.mode === "wide" || a.mode === "full-width") && keys.every((k) => k === "mode" || k === "width") &&
      (a.width === undefined || num.enc(a.width) !== undefined))
      return { "data-breakout": a.mode, ...(a.width !== undefined ? { "data-breakout-width": String(a.width) } : {}) };
  }
  return { "data-adf-marks": JSON.stringify(m) };
}

const SIMPLE_MARKS: Record<string, string> = { strong: "strong", em: "em", underline: "u", strike: "s", code: "code" };
const COLOR = /^#[0-9a-fA-F]{3,8}$/;

/** Opening and closing tag of one mark on inline content. A mark that has no exact HTML form is carried as raw JSON. */
function markTags(m: AdfMark): [string, string] {
  const a = m.attrs ?? {}, keys = Object.keys(a);
  if (SIMPLE_MARKS[m.type] && !keys.length) return [`<${SIMPLE_MARKS[m.type]}>`, `</${SIMPLE_MARKS[m.type]}>`];
  if (m.type === "subsup" && keys.length === 1 && (a.type === "sub" || a.type === "sup")) return [`<${a.type}>`, `</${a.type}>`];
  if (m.type === "textColor" && keys.length === 1 && typeof a.color === "string" && COLOR.test(a.color)) return [`<span style="color: ${a.color}">`, "</span>"];
  if (m.type === "backgroundColor" && keys.length === 1 && typeof a.color === "string" && COLOR.test(a.color)) return [`<span style="background-color: ${a.color}">`, "</span>"];
  if (m.type === "annotation" && keys.length === 2 && typeof a.id === "string" && typeof a.annotationType === "string")
    return [`<span class="annotation"${attr("data-annotation-id", a.id)}${attr("data-annotation-type", a.annotationType)}>`, "</span>"];
  if (m.type === "link" && typeof a.href === "string") {
    const e = encode(LINK, { type: "link", attrs: a }, { noIds: true });
    return [open("a", e), "</a>"];
  }
  return [`<span data-type="adf-mark"${attr("data-adf-mark", JSON.stringify(m))}>`, "</span>"];
}

function withMarks(html: string, marks: AdfMark[] | undefined): string {
  if (!marks?.length) return html;
  const tags = marks.map(markTags);
  return tags.map((t) => t[0]).join("") + html + tags.map((t) => t[1]).reverse().join("");
}

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
export function dateLabel(timestamp: unknown): string {
  const d = new Date(Number(timestamp));
  return typeof timestamp === "string" && /^-?\d+$/.test(timestamp) && !Number.isNaN(d.getTime()) ? DATE_FORMAT.format(d) : "";
}

/** The name Confluence's own format gives a layout with these column widths; "layout-section" when it is none of the presets. */
function layoutName(n: AdfNode): string {
  const w = (n.content ?? []).map((c) => c.attrs?.width);
  const is = (...v: number[]) => w.length === v.length && v.every((x, k) => typeof w[k] === "number" && Math.abs(w[k] - x) < 0.5);
  return is(50, 50) ? "layout-two-equal" : is(33.33, 66.66) ? "layout-two-left-sidebar" : is(66.66, 33.33) ? "layout-two-right-sidebar"
    : is(33.33, 33.33, 33.33) ? "layout-three-equal" : is(25, 50, 25) ? "layout-three-with-sidebars" : "layout-section";
}

const KNOWN_KEYS = new Set(["type", "attrs", "content", "marks", "text"]);

/** A node as raw JSON in one piece. It converts back to exactly this node. */
export function rawNode(n: AdfNode, o: ToHtmlOptions, inline: boolean): string {
  const id = o.noIds ? undefined : typeof n.attrs?.localId === "string" && n.attrs.localId ? n.attrs.localId : o.ids?.get(n);
  const tag = inline ? "span" : "div";
  return `<${tag}${id ? attr("data-local-id", id) : ""} data-type="adf-node"${attr("data-adf-node", JSON.stringify(n))}></${tag}>`;
}

/** Children of a node. Blocks are put on lines of their own, so a large page can be read and searched by line;
 *  a line break between blocks means nothing when the HTML is read back. */
function kids(n: AdfNode, o: ToHtmlOptions, inline: boolean): string {
  return (n.content ?? []).map((c) => emit(c, o, inline)).join(inline ? "" : "\n");
}

/** One node as HTML. inline: the node sits among inline content (its marks become wrapping elements). */
export function emit(n: AdfNode, o: ToHtmlOptions, inline: boolean): string {
  const table = ATTRS[n.type];
  if (n.type === "text") {
    if (typeof n.text !== "string" || n.attrs !== undefined || n.content !== undefined || Object.keys(n).some((k) => !KNOWN_KEYS.has(k))) return rawNode(n, o, true);
    return withMarks(escText(n.text), n.marks);
  }
  if (!table || Object.keys(n).some((k) => !KNOWN_KEYS.has(k)) || n.text !== undefined) return rawNode(n, o, inline);
  const html = body(n, table, o, inline);
  if (html === undefined) return rawNode(n, o, inline);
  return inline ? withMarks(html, n.marks) : html;
}

function body(n: AdfNode, table: Record<string, AttrDef>, o: ToHtmlOptions, inline: boolean): string | undefined {
  const e = encode(n.type === "media" && n.attrs?.type === "external" && typeof n.attrs?.url === "string" ? ATTRS["media:img"] : table, n, o);
  // Marks of a node that sits among blocks are attributes of its element; among inline content they are wrappers (see emit).
  const marks = inline ? {} : blockMarks(n);
  const el = (tag: string, inner: string, dataType?: string, extra: Record<string, string> = {}) => `${open(tag, e, dataType, { ...extra, ...marks })}${inner}</${tag}>`;
  const void_ = (tag: string, dataType?: string) => open(tag, e, dataType, marks);
  const blocks = () => kids(n, o, false), inlines = () => kids(n, o, true);
  switch (n.type) {
    case "paragraph": return el("p", inlines());
    case "heading": return el(`h${e.h[":level"] ?? "1"}`, inlines());
    case "bulletList": return el("ul", blocks());
    case "orderedList": return el("ol", blocks());
    case "listItem": return el("li", blocks());
    case "blockquote": return el("blockquote", blocks());
    case "rule": return void_("hr");
    case "taskList": {
      // A nested task list is a sibling of the task it belongs to in ADF; in HTML it goes inside that task's <li>.
      const out: string[] = [];
      let openItem = false;
      const close = () => { if (openItem) { out.push("</li>"); openItem = false; } };
      for (const c of n.content ?? []) {
        if (c.type === "taskList" && openItem) { out.push(emit(c, o, false)); continue; }
        close();
        const item = c.type === "taskItem" || c.type === "blockTaskItem" ? taskItem(c, o) : undefined;
        if (item !== undefined) { out.push(item); openItem = true; } else out.push(emit(c, o, false));
      }
      close();
      return el("ul", out.join(""), "task-list");
    }
    case "taskItem": case "blockTaskItem": { const t = taskItem(n, o); return t === undefined ? undefined : t + "</li>"; }
    case "decisionList": return el("ul", blocks(), "decision-list");
    case "decisionItem": return el("li", inlines(), "decision-item");
    case "codeBlock": {
      if ((n.content ?? []).some((c) => c.type !== "text" || typeof c.text !== "string" || c.marks?.length || c.attrs)) return undefined;
      const code = (n.content ?? []).map((c) => escCode(c.text!)).join("");
      return el("pre", `<code${e.h[":language"] !== undefined ? attr("class", `language-${e.h[":language"]}`) : ""}>${code}</code>`);
    }
    case "panel": return el("div", blocks(), e.h[":panelType"] !== undefined ? `panel-${e.h[":panelType"]}` : "panel");
    case "expand": case "nestedExpand":
      return el("details", (e.h[":title"] !== undefined ? `<summary>${escText(e.h[":title"])}</summary>` : "") + blocks(), n.type === "nestedExpand" ? "nested-expand" : undefined);
    case "table": {
      const rows = n.content ?? [];
      let head = 0;
      while (head < rows.length && rows[head].type === "tableRow" && rows[head].content?.length && rows[head].content!.every((c) => c.type === "tableHeader")) head++;
      const part = (tag: string, list: AdfNode[]) => (list.length ? `<${tag}>${list.map((r) => emit(r, o, false)).join("\n")}</${tag}>` : "");
      return el("table", part("thead", rows.slice(0, head)) + part("tbody", rows.slice(head)));
    }
    case "tableRow": return el("tr", blocks());
    case "tableCell": return el("td", blocks());
    case "tableHeader": return el("th", blocks());
    case "layoutSection": return el("section", blocks(), layoutName(n));
    case "layoutColumn": return el("div", blocks(), "column");
    case "blockCard": return el("div", e.h["data-url"] !== undefined ? `<a${attr("href", e.h["data-url"])}>${escText(e.h["data-url"])}</a>` : "", "block-card");
    case "embedCard": return el("div", e.h[":src"] !== undefined ? `<iframe${attr("src", e.h[":src"])}></iframe>` : "", "embed-card");
    case "extension": return el("div", escText(e.h[":text"] ?? ""), "extension");
    case "bodiedExtension": return el("div", blocks(), "bodied-extension");
    case "multiBodiedExtension": return el("div", blocks(), "multi-bodied-extension");
    case "extensionFrame": return el("div", blocks(), "extension-frame");
    case "syncBlock": return el("div", "", "sync-block");
    case "bodiedSyncBlock": return el("div", blocks(), "bodied-sync-block");
    case "mediaSingle": return el("figure", blocks(), "media-single");
    case "mediaGroup": return el("div", blocks(), "media-group");
    case "media": return e.h["src"] !== undefined ? void_("img") : el("div", "", "media");
    case "caption": return el("figcaption", inlines());
    case "hardBreak": return void_("br");
    case "mention": return el("span", escText(e.h[":text"] ?? ""), "mention");
    case "emoji": return el("span", escText(typeof n.attrs?.text === "string" ? n.attrs.text : typeof n.attrs?.shortName === "string" ? n.attrs.shortName : ""), "emoji");
    case "date": return el("time", escText(dateLabel(n.attrs?.timestamp)), e.h["datetime"] === undefined ? "date" : undefined);
    case "status": return el("span", escText(typeof n.attrs?.text === "string" ? n.attrs.text : ""), "status");
    case "placeholder": return el("span", escText(e.h[":text"] ?? ""), "placeholder");
    case "inlineCard": return el("a", "", undefined, { "data-card-appearance": "inline" });
    case "inlineExtension": return el("span", escText(e.h[":text"] ?? ""), "inline-extension");
    case "mediaInline": return el("span", "", "media-inline");
  }
  return undefined;
}

/** <li …><input type="checkbox"> text — left open, so a nested task list can be put inside it. */
function taskItem(n: AdfNode, o: ToHtmlOptions): string | undefined {
  if (Object.keys(n).some((k) => !KNOWN_KEYS.has(k)) || n.text !== undefined) return undefined;
  const e = encode(ATTRS[n.type], n, o);
  const box = `<input type="checkbox"${e.h[":state"] === "DONE" ? " checked" : ""}>`;
  return n.type === "taskItem"
    ? `${open("li", e, "task-item", blockMarks(n))}${box} ${kids(n, o, true)}`
    : `${open("li", e, "block-task-item", blockMarks(n))}${box}${kids(n, o, false)}`;
}

/** A whole document, or a list of block nodes, as HTML. */
export function adfToHtml(doc: AdfNode | AdfNode[], o: ToHtmlOptions = {}): { html: string; raw: RawNode[] } {
  const nodes = Array.isArray(doc) ? doc : doc.content ?? [];
  const raw: RawNode[] = [];
  const html = nodes.map((n) => {
    const h = emit(n, o, false);
    if (IS_RAW.test(h)) { raw.push(rawOf(n, o)); return h; }
    if (!o.verify) return h;
    const back = htmlToAdf(h, "doc");
    if (!back.errors.length && back.nodes.length === 1 && sameNode(back.nodes[0], n)) return h;
    raw.push(rawOf(n, o));
    return rawNode(n, o, false);
  }).join("\n");
  return { html, raw };
}
const IS_RAW = /^<div(?: data-local-id=(?:"[^"]*"|'[^']*'))? data-type="adf-node"/;
const rawOf = (n: AdfNode, o: ToHtmlOptions): RawNode => ({ type: n.type, ...(typeof n.attrs?.localId === "string" && n.attrs.localId ? { localId: n.attrs.localId } : o.ids?.get(n) ? { localId: o.ids.get(n) } : {}) });

/** Inline content (the children of a paragraph) as HTML. */
export function inlineToHtml(nodes: AdfNode[], o: ToHtmlOptions = {}): string {
  return nodes.map((n) => emit(n, o, true)).join("");
}

export { INLINE_PARENTS };
