// Section-aware editing of Confluence storage format (XHTML) by string splicing.
// Untouched parts of the page stay byte-for-byte identical, so macros/layouts the agent never saw are preserved.
import { parseDocument } from "htmlparser2";
import type { AnyNode, Element } from "domhandler";
import { Marked } from "marked";

const PARSE_OPTS = { xmlMode: true, withStartIndices: true, withEndIndices: true, decodeEntities: false } as const;
const HEADING = /^h([1-6])$/;

export interface Section {
  id: string;          // stable within one version: s1, s2, ...
  level: number;
  title: string;
  start: number;       // index of "<hN"
  headingEnd: number;  // index just after "</hN>"
  end: number;         // exclusive end of the section (next heading of same/higher level in the same container)
}

const isEl = (n: AnyNode): n is Element => n.type === "tag";

const minLevelCache = new WeakMap<Element, number>();
/** Smallest heading level in this element or its descendants (7 = none). */
function minHeadingLevel(e: Element): number {
  let v = minLevelCache.get(e);
  if (v !== undefined) return v;
  const m = e.name.match(HEADING);
  v = m ? Number(m[1]) : 7;
  if (!m) for (const ch of e.children) if (isEl(ch)) v = Math.min(v, minHeadingLevel(ch));
  minLevelCache.set(e, v);
  return v;
}

function textOf(n: AnyNode): string {
  if (n.type === "text") return (n as any).data;
  if ("children" in n) return (n as any).children.map(textOf).join("");
  return "";
}

/** All headings (any depth, e.g. inside layouts/panels) with their section ranges. */
export function outline(storage: string): Section[] {
  const doc = parseDocument(storage, PARSE_OPTS);
  const out: Section[] = [];
  const walk = (children: AnyNode[], containerEnd: number) => {
    for (let i = 0; i < children.length; i++) {
      const n = children[i];
      if (!isEl(n)) continue;
      const m = n.name.match(HEADING);
      if (m) {
        const level = Number(m[1]);
        let end = containerEnd;
        // A section ends at the next sibling heading of the same/higher level, or at a sibling container
        // (layout, panel, expand…) that itself holds such a heading — so a section never swallows a layout.
        for (let j = i + 1; j < children.length; j++) {
          const s = children[j];
          if (isEl(s) && minHeadingLevel(s) <= level) { end = s.startIndex!; break; }
        }
        out.push({ id: "", level, title: decode(textOf(n)).replace(/\s+/g, " ").trim(), start: n.startIndex!, headingEnd: n.endIndex! + 1, end });
      } else if (n.children?.length) {
        // container end = start of its closing tag
        const last = n.children[n.children.length - 1];
        walk(n.children, last.endIndex! + 1);
      }
    }
  };
  const top = doc.children;
  walk(top, top.length ? top[top.length - 1].endIndex! + 1 : storage.length);
  out.sort((a, b) => a.start - b.start).forEach((s, i) => (s.id = `s${i + 1}`));
  return out;
}

export function findSection(storage: string, selector: string): Section {
  const secs = outline(storage);
  const sel = selector.trim();
  const byId = secs.find((s) => s.id === sel);
  if (byId) return byId;
  const want = sel.replace(/^#+\s*/, "").toLowerCase();
  const hits = secs.filter((s) => s.title.toLowerCase() === want);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new EditError(`Heading "${selector}" appears ${hits.length} times; use the section id (${hits.map((h) => h.id).join(", ")}) from outline.`);
  const partial = secs.filter((s) => s.title.toLowerCase().includes(want));
  throw new EditError(`Section "${selector}" not found.` + (partial.length ? ` Did you mean: ${partial.slice(0, 5).map((s) => `${s.id} "${s.title}"`).join(", ")}?` : " Call confluence_get_page with outline=true."));
}

export class EditError extends Error {}

export type EditOp =
  | { op: "replace_text"; find: string; replace: string; occurrence?: number; all?: boolean }
  | { op: "replace_section"; section: string; content: string; contentFormat?: Fmt; keepHeading?: boolean }
  | { op: "insert_before_section" | "insert_after_section" | "append_to_section"; section: string; content: string; contentFormat?: Fmt }
  | { op: "delete_section"; section: string }
  | { op: "append" | "prepend"; content: string; contentFormat?: Fmt };
type Fmt = "markdown" | "storage";

export interface EditResult {
  storage: string;
  changes: Array<{ op: string; target?: string; removedChars: number; addedChars: number; preview: string }>;
}

export function applyEdits(storage: string, ops: EditOp[]): EditResult {
  let s = storage;
  const changes: EditResult["changes"] = [];
  const splice = (from: number, to: number, ins: string, op: string, target?: string) => {
    s = s.slice(0, from) + ins + s.slice(to);
    const snip = s.slice(Math.max(0, from - 60), Math.min(s.length, from + ins.length + 60));
    changes.push({ op, target, removedChars: to - from, addedChars: ins.length,
      preview: snip.length > 700 ? snip.slice(0, 340) + " …[snip]… " + snip.slice(-340) : snip });
  };
  for (const [idx, o] of ops.entries()) {
    const where = `operation #${idx + 1} (${o.op})`;
    try {
      switch (o.op) {
        case "replace_text": {
          if (!o.find) throw new EditError("find must be non-empty");
          assertNotCut(o.replace);
          const positions: number[] = [];
          for (let p = s.indexOf(o.find); p !== -1; p = s.indexOf(o.find, p + o.find.length)) positions.push(p);
          if (!positions.length) throw new EditError(`text not found in storage XHTML: ${JSON.stringify(o.find.slice(0, 80))}. Match the raw storage (get the section with format=storage).`);
          if (positions.length > 1 && !o.all && !o.occurrence)
            throw new EditError(`text occurs ${positions.length} times; add more context, set occurrence (1-based) or all=true.`);
          const targets = o.all ? positions : [positions[(o.occurrence ?? 1) - 1]];
          if (targets[0] === undefined) throw new EditError(`occurrence ${o.occurrence} out of range (found ${positions.length}).`);
          for (const p of [...targets].reverse()) splice(p, p + o.find.length, o.replace, o.op, o.find.slice(0, 40));
          break;
        }
        case "replace_section": {
          const sec = findSection(s, o.section);
          const body = toStorage(o.content, o.contentFormat);
          splice(o.keepHeading === false ? sec.start : sec.headingEnd, sec.end, body, o.op, sec.title);
          break;
        }
        case "insert_before_section": { const sec = findSection(s, o.section); splice(sec.start, sec.start, toStorage(o.content, o.contentFormat), o.op, sec.title); break; }
        case "insert_after_section":
        case "append_to_section": { const sec = findSection(s, o.section); splice(sec.end, sec.end, toStorage(o.content, o.contentFormat), o.op, sec.title); break; }
        case "delete_section": { const sec = findSection(s, o.section); splice(sec.start, sec.end, "", o.op, sec.title); break; }
        case "append": splice(s.length, s.length, toStorage(o.content, o.contentFormat), o.op); break;
        case "prepend": splice(0, 0, toStorage(o.content, o.contentFormat), o.op); break;
        default: throw new EditError(`unknown op ${(o as any).op}`);
      }
    } catch (e) {
      if (e instanceof EditError) throw new EditError(`${where}: ${e.message}`);
      throw e;
    }
  }
  return { storage: s, changes };
}

/** Slice of storage for one section (heading included). */
export function sectionStorage(storage: string, selector: string): { section: Section; storage: string } {
  const sec = findSection(storage, selector);
  return { section: sec, storage: storage.slice(sec.start, sec.end) };
}

// ---------- markdown -> storage ----------
const md = new Marked({ gfm: true, breaks: false });
md.use({
  renderer: {
    code({ text, lang }) {
      const safe = text.replace(/]]>/g, "]]]]><![CDATA[>");
      const language = (lang ?? "").trim().split(/\s+/)[0];
      return `<ac:structured-macro ac:name="code">${language ? `<ac:parameter ac:name="language">${escapeXml(language)}</ac:parameter>` : ""}` +
        `<ac:plain-text-body><![CDATA[${safe}]]></ac:plain-text-body></ac:structured-macro>`;
    },
  },
});

export function markdownToStorage(markdown: string): string {
  let html = md.parse(markdown, { async: false }) as string;
  // XHTML: close void elements, drop GFM task checkboxes (render as text symbols)
  html = html
    .replace(/<input[^>]*checked[^>]*>\s*/g, "☑ ")
    .replace(/<input[^>]*type="checkbox"[^>]*>\s*/g, "☐ ")
    .replace(/<(br|hr)\s*>/g, "<$1/>")
    .replace(/<img([^>]*?)\s*\/?>/g, "<img$1/>");
  return html.trim();
}

/** Marks left where a tool result was cut: by maxChars here, or by the chat client. */
const CUT_MARK = /…\[truncated \d+ chars\]|…\[result truncated;|\[Tool response was too long and was truncated\.\]/;

/** Refuse to write text copied from a result that was cut: saving it would drop the part that was never read. */
export function assertNotCut(content: string): void {
  if (CUT_MARK.test(content ?? ""))
    throw new EditError("the content contains a truncation marker, so it was copied from a result that was cut. Read the full text (by section if needed) and send it without the marker.");
}

export function toStorage(content: string, fmt: Fmt = "markdown"): string {
  assertNotCut(content);
  return fmt === "storage" ? content : markdownToStorage(content);
}

function escapeXml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function decode(s: string) {
  return s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}
