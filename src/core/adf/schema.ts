// The one table that says how an ADF node's attributes are written as HTML attributes, used by both directions
// (toHtml.ts and fromHtml.ts). ADF (atlas_doc_format) is the document tree Confluence and Jira store.
//
// Nothing in this table decides whether content survives. An attribute, mark or node type that is not listed here is
// carried as raw JSON (data-adf-attrs, data-adf-marks, data-adf-node) and comes back unchanged, and a read checks every
// top-level node by converting it back (see toHtml.ts). The table only decides how readable the HTML is.

export interface AdfMark { type: string; attrs?: Record<string, any> }
export interface AdfNode { type: string; attrs?: Record<string, any>; content?: AdfNode[]; marks?: AdfMark[]; text?: string; [k: string]: any }

/** enc: undefined = this value cannot be written in this form (it is then carried as raw JSON). dec: undefined = invalid text. */
export interface Codec { enc(v: unknown): string | undefined; dec(s: string): unknown }

export const str: Codec = { enc: (v) => (typeof v === "string" ? v : undefined), dec: (s) => s };
/** A string that is shown as element text: an empty one cannot be told from a missing one there. */
export const text: Codec = { enc: (v) => (typeof v === "string" && v !== "" ? v : undefined), dec: (s) => s };
export const num: Codec = {
  enc: (v) => (typeof v === "number" && Number.isFinite(v) && Number(String(v)) === v ? String(v) : undefined),
  dec: (s) => (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s.trim()) ? Number(s) : undefined),
};
export const int: Codec = {
  enc: (v) => (typeof v === "number" && Number.isInteger(v) ? String(v) : undefined),
  dec: (s) => (/^-?\d+$/.test(s.trim()) ? Number(s) : undefined),
};
export const bool: Codec = {
  enc: (v) => (typeof v === "boolean" ? String(v) : undefined),
  dec: (s) => (s === "true" ? true : s === "false" ? false : undefined),
};
export const json: Codec = {
  enc: (v) => JSON.stringify(v),
  dec: (s) => { try { return JSON.parse(s); } catch { return undefined; } },
};
const numList: Codec = {
  enc: (v) => (Array.isArray(v) && v.length > 0 && v.every((x) => num.enc(x) !== undefined) ? v.join(",") : undefined),
  dec: (s) => { const parts = s.split(",").map((x) => num.dec(x)); return parts.every((x) => x !== undefined) ? parts : undefined; },
};
const oneOf = (...values: string[]): Codec => ({
  enc: (v) => (typeof v === "string" && values.includes(v) ? v : undefined),
  dec: (s) => (values.includes(s) ? s : undefined),
});
const level: Codec = { enc: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 6 ? String(v) : undefined), dec: (s) => int.dec(s) };
/** A word that can sit inside another attribute value (data-type="panel-info", class="language-java"). */
const word: Codec = { enc: (v) => (typeof v === "string" && /^[\w+#.-]+$/.test(v) ? v : undefined), dec: (s) => s };
/** ADF keeps a date as milliseconds since 1970 in a string; HTML shows the calendar day. Only a whole UTC day can be written that way. */
export const date: Codec = {
  enc: (v) => {
    if (typeof v !== "string" || !/^-?\d+$/.test(v)) return undefined;
    const d = new Date(Number(v));
    if (Number.isNaN(d.getTime())) return undefined;
    const iso = d.toISOString();
    return iso.endsWith("T00:00:00.000Z") && /^\d{4}-/.test(iso) && date.dec(iso.slice(0, 10)) === v ? iso.slice(0, 10) : undefined;
  },
  dec: (s) => {
    const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return undefined;
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s.trim() ? undefined : String(ms);
  },
};

/** html: the HTML attribute. A name starting with ":" is not an attribute but another place in the element (its tag, text or a child),
 *  filled and read by the code for that element. def: the value a parse gives when the attribute is missing; it is left out on write. */
export interface AttrDef { html: string; codec: Codec; def?: string | number | boolean }
const A = (html: string, codec: Codec = str, def?: string | number | boolean): AttrDef => ({ html, codec, def });

const CELL = { colspan: A("colspan", int, 1), rowspan: A("rowspan", int, 1), colwidth: A("data-colwidth", numList), background: A("data-background") };
const EXTENSION = { extensionKey: A("data-extension-key"), extensionType: A("data-extension-type"), parameters: A("data-parameters", json), layout: A("data-layout") };

export const ATTRS: Record<string, Record<string, AttrDef>> = {
  paragraph: {},
  heading: { level: A(":level", level) },
  bulletList: {},
  orderedList: { order: A("start", int, 1) },
  listItem: {},
  taskList: {},
  taskItem: { state: A(":state", oneOf("TODO", "DONE"), "TODO") },
  blockTaskItem: { state: A(":state", oneOf("TODO", "DONE"), "TODO") },
  decisionList: {},
  decisionItem: { state: A("data-state") },
  blockquote: {},
  rule: {},
  codeBlock: { language: A(":language", word), uniqueId: A("data-unique-id") },
  panel: { panelType: A(":panelType", word), panelIcon: A("data-icon"), panelIconId: A("data-icon-id"), panelIconText: A("data-icon-text"), panelColor: A("data-color") },
  expand: { title: A(":title", text) },
  nestedExpand: { title: A(":title", text) },
  table: { layout: A("data-layout"), width: A("data-width", num), displayMode: A("data-display-mode"), isNumberColumnEnabled: A("data-number-column", bool) },
  tableRow: {},
  tableCell: CELL,
  tableHeader: CELL,
  layoutSection: { columnRuleStyle: A("data-column-rule-style") },
  layoutColumn: { width: A("data-width", num) },
  blockCard: { url: A("data-url") },
  embedCard: { url: A(":src"), layout: A("data-layout"), width: A("data-width", num), originalWidth: A("data-original-width", num), originalHeight: A("data-original-height", num) },
  extension: { ...EXTENSION, text: A(":text", text) },
  bodiedExtension: EXTENSION,
  inlineExtension: { extensionKey: EXTENSION.extensionKey, extensionType: EXTENSION.extensionType, parameters: EXTENSION.parameters, text: A(":text", text) },
  multiBodiedExtension: EXTENSION,
  extensionFrame: {},
  syncBlock: { resourceId: A("data-resource-id") },
  bodiedSyncBlock: { resourceId: A("data-resource-id") },
  mediaSingle: { layout: A("data-layout"), width: A("data-width", num), widthType: A("data-width-type") },
  mediaGroup: {},
  media: { type: A("data-media-type"), id: A("data-id"), collection: A("data-collection"), alt: A("data-alt"), width: A("data-width", num), height: A("data-height", num), occurrenceKey: A("data-occurrence-key") },
  /** media of type "external", written as <img>. */
  "media:img": { type: A(":type", oneOf("external"), "external"), url: A("src"), alt: A("alt"), width: A("width", num), height: A("height", num) },
  mediaInline: { type: A("data-media-type"), id: A("data-media-id"), collection: A("data-media-collection"), alt: A("data-alt"), width: A("data-width", num), height: A("data-height", num) },
  caption: {},
  hardBreak: {},
  mention: { id: A("data-user-id"), accessLevel: A("data-access-level"), userType: A("data-user-type"), text: A(":text", text) },
  emoji: { shortName: A("data-shortname"), id: A("data-emoji-id"), text: A("data-emoji-text") },
  date: { timestamp: A("datetime", date) },
  status: { color: A("data-color"), style: A("data-status-style"), text: A(":text", str, "") },
  placeholder: { text: A(":text", text) },
  inlineCard: { url: A("href") },
};

/** Attributes of a link mark. */
export const LINK: Record<string, AttrDef> = { href: A("href"), title: A("title"), __confluenceMetadata: A("data-confluence-metadata", json) };

/** Node types whose children are inline (text, mentions, …); the others in ATTRS that have children hold blocks or their own item type. */
export const INLINE_PARENTS = new Set(["paragraph", "heading", "taskItem", "decisionItem", "caption"]);
/** Inline node types (they sit inside INLINE_PARENTS). */
export const INLINE_NODES = new Set(["text", "hardBreak", "mention", "emoji", "date", "status", "placeholder", "inlineCard", "inlineExtension", "mediaInline"]);

/** Node types that get no localId written into the document. Confluence drops one on a line break, and it was not checked
 *  that it accepts one on the others, so they get an id for one read only (see ids.ts). text never has one. */
export const NO_STORED_ID = new Set(["text", "hardBreak", "media", "mediaInline", "mediaGroup", "caption", "extensionFrame", "multiBodiedExtension", "syncBlock", "bodiedSyncBlock"]);
/** Of those, the ones that are shown without any id (they are addressed through their parent). */
export const NO_ID = new Set(["text", "hardBreak", "media", "caption"]);

const sortKeys = (v: any): any =>
  Array.isArray(v) ? v.map(sortKeys)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sortKeys(v[k])]))
      : v;

/** The form two nodes are compared in: key order does not count, an empty attrs / marks / content is the same as none,
 *  and neighbouring text with the same marks is one text (ProseMirror, which Confluence uses, never keeps them apart). */
export function canon(n: AdfNode): AdfNode {
  const out: AdfNode = { type: n.type };
  for (const k of Object.keys(n).sort()) {
    if (k === "type" || n[k] === undefined) continue;
    if (k === "attrs") { if (n.attrs && Object.keys(n.attrs).length) out.attrs = sortKeys(n.attrs); }
    else if (k === "marks") { if (n.marks?.length) out.marks = n.marks.map((m) => sortKeys(m.attrs && !Object.keys(m.attrs).length ? { type: m.type } : m)); }
    else if (k === "content") {
      const kids: AdfNode[] = [];
      for (const c of n.content ?? []) {
        const cc = canon(c), last = kids[kids.length - 1];
        if (cc.type === "text" && last?.type === "text" && JSON.stringify(last.marks ?? []) === JSON.stringify(cc.marks ?? [])) last.text = (last.text ?? "") + (cc.text ?? "");
        else kids.push(cc);
      }
      if (kids.length) out.content = kids;
    } else out[k] = sortKeys(n[k]);
  }
  return out;
}
export const sameNode = (a: AdfNode, b: AdfNode) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
