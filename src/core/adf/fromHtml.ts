// HTML → ADF, for the HTML an agent writes (a whole body, or the value of one edit).
//
// Strict on purpose: an element, attribute or value this parser does not know is an error that names it, and nothing is saved.
// It is never skipped, because skipping is how content gets lost without anyone noticing. Whether the resulting ADF is valid
// (which node may sit inside which) is left to Confluence / Jira, which check it when the document is saved.
import { parseDocument } from "htmlparser2";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { ATTRS, LINK, NO_STORED_ID, json, num, type AdfMark, type AdfNode, type AttrDef } from "./schema";

interface Dom { type: string; name: string; attribs: Record<string, string>; children: Dom[]; data: string; startIndex: number | null; endIndex: number | null }

export interface ParseResult {
  nodes: AdfNode[];
  errors: string[];
  /** data-local-id of nodes whose id is not stored in the document (see NO_STORED_ID). */
  virtualIds: Map<AdfNode, string>;
}

class Cx {
  errors: string[] = [];
  virtual = new Map<AdfNode, string>();
  constructor(private src: string) {}
  err(message: string, el?: Dom) {
    if (this.errors.length >= 12) return;
    const at = el && el.startIndex !== null ? ` at ${this.src.slice(el.startIndex, Math.min((el.endIndex ?? el.startIndex) + 1, el.startIndex + 140))}` : "";
    const full = message + at;
    if (!this.errors.includes(full)) this.errors.push(full);
  }
}

/** Reads the attributes of one element and remembers which were used; the rest are reported. */
class Taker {
  private used = new Set<string>();
  constructor(readonly el: Dom, private cx: Cx) {}
  get(name: string): string | undefined {
    this.used.add(name);
    const v = this.el.attribs[name];
    return v === undefined ? undefined : decodeHTMLAttribute(v);
  }
  skip(...names: string[]) { for (const n of names) this.used.add(n); return this; }
  done() { for (const name of Object.keys(this.el.attribs)) if (!this.used.has(name)) this.cx.err(`Unsupported attribute '${name}' on <${this.el.name}>`, this.el); }
}

const isTag = (d: Dom, name?: string) => d.type === "tag" && (name === undefined || d.name === name);
const isBlank = (d: Dom) => d.type === "comment" || d.type === "directive" || (d.type === "text" && !/\S/.test(d.data));
const meaningful = (nodes: Dom[]) => nodes.filter((d) => !isBlank(d));
/** The text of an element, as written (no whitespace handling). */
const rawText = (d: Dom): string => (d.type === "text" ? d.data : (d.children ?? []).map(rawText).join(""));
const textOf = (d: Dom): string => decodeHTML(rawText(d));
const hasTags = (d: Dom): boolean => (d.children ?? []).some((c) => c.type === "tag");

function decode(table: Record<string, AttrDef>, t: Taker, pseudo: Record<string, string | undefined>, cx: Cx): Record<string, any> {
  const attrs: Record<string, any> = {};
  const absent = new Set((t.get("data-adf-absent") ?? "").split(/\s+/).filter(Boolean));
  for (const [k, def] of Object.entries(table)) {
    const raw = def.html.startsWith(":") ? pseudo[def.html] : t.get(def.html);
    if (raw !== undefined) {
      const v = def.codec.dec(raw);
      if (v === undefined) cx.err(`Invalid value "${raw.slice(0, 60)}" for ${def.html.startsWith(":") ? k : def.html} on <${t.el.name}>`, t.el);
      else attrs[k] = v;
    } else if (def.def !== undefined && !absent.has(k)) attrs[k] = def.def;
  }
  const residual = t.get("data-adf-attrs");
  if (residual !== undefined) {
    const o = json.dec(residual);
    if (o && typeof o === "object" && !Array.isArray(o)) Object.assign(attrs, o);
    else cx.err("data-adf-attrs must hold a JSON object", t.el);
  }
  return attrs;
}

function blockMarks(t: Taker, cx: Cx): AdfMark[] {
  const raw = t.get("data-adf-marks");
  if (raw !== undefined) {
    const m = json.dec(raw);
    if (Array.isArray(m) && m.every((x) => x && typeof x === "object" && typeof x.type === "string")) return m as AdfMark[];
    cx.err("data-adf-marks must hold a JSON array of marks", t.el);
    return [];
  }
  const marks: AdfMark[] = [];
  for (const [prop, value] of styleOf(t.get("style"))) {
    if (prop === "text-align") {
      if (value === "center" || value === "end" || value === "right") marks.push({ type: "alignment", attrs: { align: value === "right" ? "end" : value } });
      else if (value !== "left" && value !== "start") cx.err(`Unsupported text-align "${value}" (use center or end)`, t.el);
    } else if (prop === "margin-left") {
      const px = value.match(/^(\d+)px$/);
      const level = px ? Number(px[1]) / 30 : NaN;
      if (Number.isInteger(level) && level >= 1 && level <= 6) marks.push({ type: "indentation", attrs: { level } });
      else cx.err(`Unsupported margin-left "${value}" (use a multiple of 30px, up to 180px)`, t.el);
    } else cx.err(`Unsupported style '${prop}' on <${t.el.name}>`, t.el);
  }
  const mode = t.get("data-breakout"), width = t.get("data-breakout-width");
  if (mode !== undefined) {
    const w = width === undefined ? undefined : num.dec(width);
    if (mode !== "wide" && mode !== "full-width") cx.err(`Unsupported data-breakout "${mode}" (use wide or full-width)`, t.el);
    else if (width !== undefined && w === undefined) cx.err(`Invalid data-breakout-width "${width}"`, t.el);
    else marks.push({ type: "breakout", attrs: { mode, ...(w !== undefined ? { width: w } : {}) } });
  }
  return marks;
}

function styleOf(style: string | undefined): Array<[string, string]> {
  return (style ?? "").split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
    const k = d.indexOf(":");
    return [d.slice(0, k < 0 ? d.length : k).trim().toLowerCase(), k < 0 ? "" : d.slice(k + 1).trim()] as [string, string];
  });
}

interface BuildOptions { table?: string; inline?: boolean; skip?: string[] }

/** One ADF node from one element: its attributes through the table in schema.ts, its id, its block marks. */
function build(type: string, el: Dom, cx: Cx, pseudo: Record<string, string | undefined>, content: AdfNode[] | undefined, o: BuildOptions = {}): AdfNode {
  const t = new Taker(el, cx).skip("data-type", ...(o.skip ?? []));
  const node: AdfNode = { type };
  const attrs = decode(ATTRS[o.table ?? type], t, pseudo, cx);
  const id = t.get("data-local-id");
  if (id) { if (NO_STORED_ID.has(type)) cx.virtual.set(node, id); else if (attrs.localId === undefined) attrs.localId = id; }
  if (Object.keys(attrs).length) node.attrs = attrs;
  if (!o.inline) { const marks = blockMarks(t, cx); if (marks.length) node.marks = marks; }
  if (content?.length) node.content = content;
  t.done();
  return node;
}

function rawNodeOf(el: Dom, cx: Cx): AdfNode | undefined {
  const t = new Taker(el, cx).skip("data-type", "data-local-id");
  const n = json.dec(t.get("data-adf-node") ?? "") as AdfNode | undefined;
  t.done();
  if (n && typeof n === "object" && !Array.isArray(n) && typeof n.type === "string") return n;
  cx.err("data-adf-node must hold one ADF node as JSON", el);
  return undefined;
}

function noAttrs(el: Dom, cx: Cx) { new Taker(el, cx).done(); }
const orParagraph = (content: AdfNode[]): AdfNode[] => (content.length ? content : [{ type: "paragraph" }]);

// ---------- inline content ----------

type Tok = { k: "text"; text: string; marks: AdfMark[] } | { k: "nl"; marks: AdfMark[] } | { k: "node"; node: AdfNode };

const SIMPLE: Record<string, string> = { strong: "strong", b: "strong", em: "em", i: "em", u: "underline", s: "strike", del: "strike", strike: "strike", code: "code" };
const INLINE_TAGS = new Set([...Object.keys(SIMPLE), "sub", "sup", "a", "span", "br", "time"]);
const isInlineEl = (d: Dom) => INLINE_TAGS.has(d.name) && !(d.name === "a" && /^(block|embed)$/.test(d.attribs["data-card-appearance"] ?? ""));

/** A line break in the HTML source, with the indentation around it, is layout: it reads as one space, or as nothing at the edge
 *  of a block. A line break that belongs to the text arrives as a character reference (&#10;) and is kept. */
function pushText(raw: string, marks: AdfMark[], out: Tok[]) {
  raw.split(/[ \t]*[\r\n][ \t\r\n]*/).forEach((part, i) => {
    if (i) out.push({ k: "nl", marks });
    if (part) out.push({ k: "text", text: decodeHTML(part), marks });
  });
}

function inlineToks(nodes: Dom[], marks: AdfMark[], cx: Cx, out: Tok[]) {
  for (const d of nodes) {
    if (d.type === "text") pushText(d.data, marks, out);
    else if (d.type === "tag") inlineEl(d, marks, cx, out);
  }
}

function inlineEl(d: Dom, marks: AdfMark[], cx: Cx, out: Tok[]) {
  const node = (n: AdfNode | undefined) => {
    if (!n) return;
    if (marks.length && n.marks === undefined) n.marks = marks;
    out.push({ k: "node", node: n });
  };
  const inner = (mark: AdfMark) => inlineToks(d.children, [...marks, mark], cx, out);
  const leaf = (type: string, pseudo: Record<string, string | undefined> = {}) => build(type, d, cx, pseudo, undefined, { inline: true });
  if (SIMPLE[d.name]) { noAttrs(d, cx); return inner({ type: SIMPLE[d.name] }); }
  switch (d.name) {
    case "sub": case "sup": noAttrs(d, cx); return inner({ type: "subsup", attrs: { type: d.name } });
    case "br": return node(leaf("hardBreak"));
    case "time": {
      const n = leaf("date");
      if (n.attrs?.timestamp === undefined) cx.err('A date needs datetime="YYYY-MM-DD"', d);
      return node(n);
    }
    case "a": {
      if (d.attribs["data-card-appearance"] !== undefined) {
        const n = build("inlineCard", d, cx, {}, undefined, { inline: true, skip: ["data-card-appearance"] });
        if (d.attribs["data-card-appearance"] !== "inline") cx.err('data-card-appearance must be "inline", "block" or "embed"', d);
        return node(n);
      }
      const t = new Taker(d, cx);
      const attrs = decode(LINK, t, {}, cx);
      t.done();
      if (typeof attrs.href !== "string") { cx.err("A link needs an href", d); return; }
      return inner({ type: "link", attrs });
    }
    case "span": {
      const type = d.attribs["data-type"];
      const label = { ":text": textOf(d) || undefined };
      switch (type) {
        case "status": {
          const n = leaf("status", label);
          if (n.attrs?.color === undefined) n.attrs = { ...n.attrs, color: "neutral" };
          return node(n);
        }
        case "mention": {
          const n = leaf("mention", label);
          if (typeof n.attrs?.id !== "string") cx.err("A mention needs data-user-id (an Atlassian account id)", d);
          return node(n);
        }
        case "emoji": {
          const n = leaf("emoji");
          if (typeof n.attrs?.shortName !== "string") cx.err('An emoji needs data-shortname (for example ":rocket:")', d);
          return node(n);
        }
        case "placeholder": return node(leaf("placeholder", label));
        case "inline-extension": return node(extensionOf("inlineExtension", d, cx, label, undefined, true));
        case "media-inline": return node(leaf("mediaInline"));
        case "adf-node": return node(rawNodeOf(d, cx));
        case "adf-mark": {
          const t = new Taker(d, cx).skip("data-type");
          const m = json.dec(t.get("data-adf-mark") ?? "") as AdfMark | undefined;
          t.done();
          if (!m || typeof m !== "object" || typeof m.type !== "string") { cx.err("data-adf-mark must hold one ADF mark as JSON", d); return; }
          return inner(m);
        }
        case undefined: break;
        default: cx.err(`Unsupported data-type "${type}" on <span>`, d); return;
      }
      const t = new Taker(d, cx);
      const cls = t.get("class");
      if (cls !== undefined) {
        const id = t.get("data-annotation-id"), annotationType = t.get("data-annotation-type");
        t.done();
        if (cls !== "annotation" || id === undefined || annotationType === undefined) { cx.err("Unsupported class on <span> (only class=\"annotation\" with data-annotation-id and data-annotation-type)", d); return; }
        return inner({ type: "annotation", attrs: { id, annotationType } });
      }
      const added: AdfMark[] = [];
      for (const [prop, value] of styleOf(t.get("style"))) {
        if ((prop === "color" || prop === "background-color") && /^#[0-9a-fA-F]{3,8}$/.test(value)) added.push({ type: prop === "color" ? "textColor" : "backgroundColor", attrs: { color: value } });
        else cx.err(`Unsupported style '${prop}: ${value}' on <span> (use color or background-color with a hex value)`, d);
      }
      t.done();
      return inlineToks(d.children, [...marks, ...added], cx, out);
    }
    case "img": cx.err("An image cannot sit inside a line of text: put the <img> or the media figure on its own, outside <p>", d); return;
    default: cx.err(`Unsupported HTML element <${d.name}>`, d);
  }
}

function assemble(toks: Tok[]): AdfNode[] {
  const out: AdfNode[] = [];
  const text = (s: string, marks: AdfMark[]) => {
    const last = out[out.length - 1];
    if (last?.type === "text" && JSON.stringify(last.marks ?? []) === JSON.stringify(marks)) last.text += s;
    else out.push({ type: "text", text: s, ...(marks.length ? { marks } : {}) });
  };
  const isBreak = (t: Tok | undefined) => t?.k === "node" && t.node.type === "hardBreak";
  toks.forEach((t, i) => {
    if (t.k === "node") out.push(t.node);
    else if (t.k === "text") text(t.text, t.marks);
    else {
      const prev = toks[i - 1], next = toks[i + 1];
      if (prev && next && prev.k !== "nl" && !isBreak(prev) && !isBreak(next)) text(" ", t.marks);
    }
  });
  return out;
}

function inlineOf(nodes: Dom[], cx: Cx): AdfNode[] {
  const toks: Tok[] = [];
  inlineToks(nodes, [], cx, toks);
  return assemble(toks);
}

// ---------- blocks ----------

function blocksOf(nodes: Dom[], cx: Cx, inCell = false): AdfNode[] {
  const out: AdfNode[] = [];
  let run: Dom[] = [];
  // Text or inline elements written straight into a block container become a paragraph.
  const flush = () => {
    if (!run.length) return;
    const content = inlineOf(run, cx);
    const first = content[0], last = content[content.length - 1];
    if (first?.type === "text") first.text = first.text!.replace(/^ +/, "");
    if (last?.type === "text") last.text = last.text!.replace(/ +$/, "");
    const kept = content.filter((c) => c.type !== "text" || c.text !== "");
    if (kept.length) out.push({ type: "paragraph", content: kept });
    run = [];
  };
  for (const d of nodes) {
    if (d.type === "text") { if (run.length || /\S/.test(d.data)) run.push(d); continue; }
    if (d.type !== "tag") continue;
    if (isInlineEl(d)) { run.push(d); continue; }
    flush();
    out.push(...blockEl(d, cx, inCell));
  }
  flush();
  return out;
}

function blockEl(d: Dom, cx: Cx, inCell: boolean): AdfNode[] {
  const type = d.attribs["data-type"];
  switch (d.name) {
    case "p": {
      const kids = meaningful(d.children);
      // An image alone in a paragraph (what markdown gives) is a media node of its own.
      if (kids.length && kids.every((c) => isTag(c, "img")) && !Object.keys(d.attribs).length) return kids.map((img) => imageOf(img, cx));
      return [build("paragraph", d, cx, {}, inlineOf(d.children, cx))];
    }
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
      return [build("heading", d, cx, { ":level": d.name[1] }, inlineOf(d.children, cx))];
    case "ul":
      if (type === "task-list" || (type === undefined && looksLikeTasks(d))) return [build("taskList", d, cx, {}, taskChildren(d.children, cx))];
      if (type === "decision-list") return [build("decisionList", d, cx, {}, decisionItems(d.children, cx))];
      if (type !== undefined) { cx.err(`Unsupported data-type "${type}" on <ul>`, d); return []; }
      return [build("bulletList", d, cx, {}, listItems(d.children, cx))];
    case "ol": return [build("orderedList", d, cx, {}, listItems(d.children, cx))];
    case "blockquote": return [build("blockquote", d, cx, {}, orParagraph(blocksOf(d.children, cx)))];
    case "hr": return [build("rule", d, cx, {}, undefined)];
    case "pre": return [codeOf(d, cx)];
    case "table": return [build("table", d, cx, {}, rowsOf(d.children, cx))];
    case "details": {
      const kids = d.children.slice();
      const at = kids.findIndex((c) => !isBlank(c));
      let title: string | undefined;
      if (at >= 0 && isTag(kids[at], "summary")) {
        if (hasTags(kids[at])) cx.err("<summary> holds the title as plain text only", kids[at]);
        noAttrs(kids[at], cx);
        title = textOf(kids[at]) || undefined;
        kids.splice(0, at + 1);
      }
      if (type !== undefined && type !== "nested-expand" && type !== "expand") cx.err(`Unsupported data-type "${type}" on <details>`, d);
      const nested = type === "nested-expand" || (type === undefined && inCell);
      return [build(nested ? "nestedExpand" : "expand", d, cx, { ":title": title }, orParagraph(blocksOf(kids, cx)))];
    }
    case "section": {
      const section = build("layoutSection", d, cx, {}, columnsOf(d.children, cx));
      const cols = section.content ?? [];
      const preset: Record<string, number[]> = { "layout-two-equal": [50, 50], "layout-two-left-sidebar": [33.33, 66.66], "layout-two-right-sidebar": [66.66, 33.33],
        "layout-three-equal": [33.33, 33.33, 33.33], "layout-three-with-sidebars": [25, 50, 25] };
      if (cols.some((c) => c.attrs?.width === undefined)) {
        const w = preset[type ?? ""];
        if (!w || w.length !== cols.length) cx.err("Give every layout column a data-width, or use a layout data-type whose number of columns matches", d);
        else cols.forEach((c, k) => { if (c.attrs?.width === undefined) c.attrs = { ...c.attrs, width: w[k] }; });
      }
      return [section];
    }
    case "figure": {
      const n = build("mediaSingle", d, cx, {}, mediaChildren(d.children, cx));
      if (n.attrs?.layout === undefined) n.attrs = { ...n.attrs, layout: "center" };
      return [n];
    }
    case "img": return [imageOf(d, cx)];
    case "a": {
      const t = new Taker(d, cx);
      const url = t.get("href"), embed = t.get("data-card-appearance") === "embed";
      t.done();
      if (url === undefined) { cx.err("A card needs an href", d); return []; }
      return [embed ? { type: "embedCard", attrs: { url, layout: "center" } } : { type: "blockCard", attrs: { url } }];
    }
    case "div": return divOf(d, cx, type);
    default:
      cx.err(`Unsupported HTML element <${d.name}>`, d);
      return [];
  }
}

function divOf(d: Dom, cx: Cx, type: string | undefined): AdfNode[] {
  if (type === undefined) { cx.err("Unsupported HTML element <div> without data-type", d); return []; }
  if (type === "panel" || type.startsWith("panel-")) return [build("panel", d, cx, { ":panelType": type.slice(6) || undefined }, orParagraph(blocksOf(d.children, cx)))];
  switch (type) {
    case "extension": return [extensionOf("extension", d, cx, { ":text": textOf(d) || undefined }, undefined)];
    case "bodied-extension": return [extensionOf("bodiedExtension", d, cx, {}, orParagraph(blocksOf(d.children, cx)))];
    case "multi-bodied-extension": return [extensionOf("multiBodiedExtension", d, cx, {}, framesOf(d.children, cx))];
    case "extension-frame": return [build("extensionFrame", d, cx, {}, orParagraph(blocksOf(d.children, cx)))];
    case "block-card": return [build("blockCard", d, cx, {}, undefined)];
    case "embed-card": {
      const frame = meaningful(d.children).find((c) => isTag(c, "iframe"));
      return [build("embedCard", d, cx, { ":src": frame ? decodeHTMLAttribute(frame.attribs.src ?? "") || undefined : undefined }, undefined)];
    }
    case "sync-block": return [build("syncBlock", d, cx, {}, undefined)];
    case "bodied-sync-block": return [build("bodiedSyncBlock", d, cx, {}, blocksOf(d.children, cx))];
    case "media-group": return [build("mediaGroup", d, cx, {}, mediaChildren(d.children, cx))];
    case "media": return [build("media", d, cx, {}, undefined)];
    case "adf-node": { const n = rawNodeOf(d, cx); return n ? [n] : []; }
    case "column": cx.err('A <div data-type="column"> belongs inside a layout <section>', d); return [];
    default: cx.err(`Unsupported data-type "${type}" on <div>`, d); return [];
  }
}

function extensionOf(type: string, d: Dom, cx: Cx, pseudo: Record<string, string | undefined>, content: AdfNode[] | undefined, inline = false): AdfNode {
  const n = build(type, d, cx, pseudo, content, { inline });
  if (typeof n.attrs?.extensionKey !== "string" || typeof n.attrs?.extensionType !== "string") cx.err("A macro needs data-extension-key and data-extension-type", d);
  return n;
}

function codeOf(d: Dom, cx: Cx): AdfNode {
  const kids = meaningful(d.children);
  const code = kids.length === 1 && isTag(kids[0], "code") ? kids[0] : undefined;
  const holder = code ?? d;
  if (hasTags(holder)) cx.err("A code block holds plain text only: write < as &lt; and & as &amp; inside it", holder);
  let language: string | undefined;
  if (code) {
    const t = new Taker(code, cx);
    language = (t.get("class") ?? "").match(/(?:^|\s)language-(\S+)/)?.[1];
    t.done();
  }
  const text = textOf(holder);
  return build("codeBlock", d, cx, { ":language": language }, text ? [{ type: "text", text }] : undefined);
}

function imageOf(img: Dom, cx: Cx): AdfNode {
  const media = build("media", img, cx, {}, undefined, { table: "media:img" });
  if (typeof media.attrs?.url !== "string") cx.err("An <img> needs a src", img);
  return { type: "mediaSingle", attrs: { layout: "center" }, content: [media] };
}

function mediaChildren(nodes: Dom[], cx: Cx): AdfNode[] {
  const out: AdfNode[] = [];
  for (const d of meaningful(nodes)) {
    if (isTag(d, "img")) out.push(build("media", d, cx, {}, undefined, { table: "media:img" }));
    else if (isTag(d, "div") && d.attribs["data-type"] === "media") out.push(build("media", d, cx, {}, undefined));
    else if (isTag(d, "figcaption")) out.push(build("caption", d, cx, {}, inlineOf(d.children, cx)));
    else if (isTag(d) && d.attribs["data-type"] === "adf-node") { const n = rawNodeOf(d, cx); if (n) out.push(n); }
    else cx.err("Only media (<div data-type=\"media\">, <img>) and <figcaption> can sit here", d.type === "tag" ? d : undefined);
  }
  return out;
}

/** Children of a container that holds one kind of item (list items, rows, cells, columns, tabs). */
function itemsOf(nodes: Dom[], cx: Cx, what: string, one: (d: Dom) => AdfNode[] | undefined): AdfNode[] {
  const out: AdfNode[] = [];
  for (const d of meaningful(nodes)) {
    const made = isTag(d) ? (d.attribs["data-type"] === "adf-node" ? ((n) => (n ? [n] : []))(rawNodeOf(d, cx)) : one(d)) : undefined;
    if (made) out.push(...made);
    else cx.err(`Only ${what} can sit here`, d.type === "tag" ? d : undefined);
  }
  return out;
}

const listItems = (nodes: Dom[], cx: Cx) => itemsOf(nodes, cx, "<li>", (d) =>
  d.name === "li" ? [build("listItem", d, cx, {}, orParagraph(blocksOf(d.children, cx)))] : undefined);

const decisionItems = (nodes: Dom[], cx: Cx) => itemsOf(nodes, cx, '<li data-type="decision-item">', (d) => {
  if (d.name !== "li") return undefined;
  const n = build("decisionItem", d, cx, {}, inlineOf(d.children, cx));
  if (n.attrs?.state === undefined) n.attrs = { ...n.attrs, state: "DECIDED" };
  return [n];
});

const rowsOf = (nodes: Dom[], cx: Cx): AdfNode[] => itemsOf(nodes, cx, "<tr> (or <thead>, <tbody>)", (d) => {
  if (d.name === "thead" || d.name === "tbody" || d.name === "tfoot") { noAttrs(d, cx); return rowsOf(d.children, cx); }
  return d.name === "tr" ? [build("tableRow", d, cx, {}, cellsOf(d.children, cx))] : undefined;
});

const cellsOf = (nodes: Dom[], cx: Cx) => itemsOf(nodes, cx, "<td> or <th>", (d) => {
  if (d.name !== "td" && d.name !== "th") return undefined;
  const content = orParagraph(blocksOf(d.children, cx, true));
  // align is what a markdown table gives; ADF keeps it on the paragraphs of the cell.
  const align = d.attribs.align === "center" ? "center" : d.attribs.align === "right" ? "end" : undefined;
  if (align) for (const c of content) if (c.type === "paragraph" && !c.marks) c.marks = [{ type: "alignment", attrs: { align } }];
  return [build(d.name === "th" ? "tableHeader" : "tableCell", d, cx, {}, content, { skip: ["align"] })];
});

const columnsOf = (nodes: Dom[], cx: Cx) => itemsOf(nodes, cx, '<div data-type="column">', (d) =>
  d.name === "div" && d.attribs["data-type"] === "column" ? [build("layoutColumn", d, cx, {}, orParagraph(blocksOf(d.children, cx)))] : undefined);

const framesOf = (nodes: Dom[], cx: Cx) => itemsOf(nodes, cx, '<div data-type="extension-frame">', (d) =>
  d.name === "div" && d.attribs["data-type"] === "extension-frame" ? [build("extensionFrame", d, cx, {}, orParagraph(blocksOf(d.children, cx)))] : undefined);

// ---------- task lists ----------

const firstReal = (nodes: Dom[]) => nodes.findIndex((c) => !isBlank(c));
const isCheckbox = (d: Dom | undefined) => !!d && isTag(d, "input") && (d.attribs.type ?? "").toLowerCase() === "checkbox";
/** A plain <ul> whose every item starts with a checkbox (what a markdown task list gives). */
function looksLikeTasks(ul: Dom): boolean {
  const items = meaningful(ul.children);
  return items.length > 0 && items.every((li) => {
    if (!isTag(li, "li")) return false;
    const first = li.children[firstReal(li.children)];
    return isCheckbox(first) || (!!first && isTag(first, "p") && isCheckbox(first.children[firstReal(first.children)]));
  });
}

const taskChildren = (nodes: Dom[], cx: Cx): AdfNode[] => itemsOf(nodes, cx, "task items (<li>)", (d) => {
  if (d.name === "ul" && d.attribs["data-type"] === "task-list") return [build("taskList", d, cx, {}, taskChildren(d.children, cx))];
  return d.name === "li" ? taskItemOf(d, cx) : undefined;
});

/** One task and, after it, the task lists nested inside its <li>: in ADF those are siblings of the task. */
function taskItemOf(li: Dom, cx: Cx): AdfNode[] {
  const block = li.attribs["data-type"] === "block-task-item";
  if (li.attribs["data-type"] !== undefined && !block && li.attribs["data-type"] !== "task-item") cx.err(`Unsupported data-type "${li.attribs["data-type"]}" on a task`, li);
  let kids = li.children.slice();
  // A lone <p> around the task text (markdown writes one for a list with blank lines) is not part of it.
  const real = meaningful(kids);
  if (!block && real.length === 1 && isTag(real[0], "p") && !Object.keys(real[0].attribs).length) kids = real[0].children.slice();
  let checked = false;
  const at = firstReal(kids);
  if (at >= 0 && isCheckbox(kids[at])) {
    const box = kids[at];
    checked = "checked" in box.attribs;
    new Taker(box, cx).skip("type", "checked", "disabled").done();
    kids = kids.slice(at + 1);
    if (!block && kids[0]?.type === "text" && kids[0].data.startsWith(" ")) kids[0] = { ...kids[0], data: kids[0].data.slice(1) };
  }
  const nested: AdfNode[] = [], body: Dom[] = [];
  for (const c of kids) {
    if (isTag(c, "ul") && c.attribs["data-type"] === "task-list") nested.push(build("taskList", c, cx, {}, taskChildren(c.children, cx)));
    else if (!nested.length) body.push(c);
    else if (!isBlank(c)) cx.err("Nothing can follow a nested task list inside a task", c.type === "tag" ? c : li);
  }
  const content = block ? blocksOf(body, cx) : inlineOf(body, cx);
  return [build(block ? "blockTaskItem" : "taskItem", li, cx, { ":state": checked ? "DONE" : undefined }, content), ...nested];
}

// ---------- entry ----------

/** Parses HTML written for the inside of a node of type `parent` ("doc" = a whole body, or blocks at the top level).
 *  The parent decides what the HTML is read as: text for a paragraph, <li> for a list, <tr> for a table, blocks elsewhere. */
export function htmlToAdf(html: string, parent = "doc"): ParseResult {
  const cx = new Cx(html);
  const dom = parseDocument(html, { decodeEntities: false, lowerCaseTags: true, lowerCaseAttributeNames: true, withStartIndices: true, withEndIndices: true })
    .children as unknown as Dom[];
  // The parser files <script> and <style> under types of their own. Here they are elements like any other: unknown ones, so they are reported.
  const asTags = (nodes: Dom[]) => { for (const d of nodes) { if (d.type === "script" || d.type === "style" || d.type === "cdata") d.type = "tag"; if (d.children) asTags(d.children); } };
  asTags(dom);
  let nodes: AdfNode[];
  switch (parent) {
    case "paragraph": case "heading": case "taskItem": case "decisionItem": case "caption": nodes = inlineOf(dom, cx); break;
    case "bulletList": case "orderedList": nodes = listItems(dom, cx); break;
    case "taskList": nodes = taskChildren(dom, cx); break;
    case "decisionList": nodes = decisionItems(dom, cx); break;
    case "table": nodes = rowsOf(dom, cx); break;
    case "tableRow": nodes = cellsOf(dom, cx); break;
    case "layoutSection": nodes = columnsOf(dom, cx); break;
    case "multiBodiedExtension": nodes = framesOf(dom, cx); break;
    case "mediaSingle": case "mediaGroup": nodes = mediaChildren(dom, cx); break;
    case "tableCell": case "tableHeader": nodes = blocksOf(dom, cx, true); break;
    default: nodes = blocksOf(dom, cx);
  }
  return { nodes, errors: cx.errors, virtualIds: cx.virtual };
}
