// A rich-text body as a tool returns it and as a tool accepts it. Shared by Confluence (pages, comments) and Jira (descriptions,
// comments): both store ADF, so both get the same HTML format and the same rules.
import type { AdfNode } from "./schema";
import { adfToHtml } from "./toHtml";
import { htmlToAdf } from "./fromHtml";
import { adfToMarkdown, markdownToAdf } from "./markdown";
import { ensureIds, type Ids } from "./ids";

export type BodyFormat = "html" | "markdown";
export interface Body { format: BodyFormat; value: string; lossyConversion?: true; lostFeatures?: string[]; unconvertedNodes?: Array<{ localId?: string; type: string }> }

/** What a caller wrote could not be read as content. Nothing is saved; message says what to fix. */
export class BodyError extends Error {}

export const emptyDoc = (): AdfNode => ({ type: "doc", version: 1, content: [] });

/** ADF as Confluence / Jira return it: an object, or a JSON string (Confluence v2 puts it in body.atlas_doc_format.value). */
export function toDoc(adf: unknown): AdfNode {
  if (adf === undefined || adf === null || adf === "") return emptyDoc();
  const doc = typeof adf === "string" ? JSON.parse(adf) : adf;
  if (!doc || typeof doc !== "object" || doc.type !== "doc") throw new BodyError("The content is not an ADF document.");
  return doc as AdfNode;
}

export function formatOf(v: unknown, fallback: BodyFormat = "html"): BodyFormat {
  if (v === undefined || v === null || v === "") return fallback;
  if (v === "html" || v === "markdown") return v;
  throw new BodyError(`Unknown format ${JSON.stringify(v)}: use "html" or "markdown".`);
}

/** A document for reading. withIds: give every node an id an edit can name (the document is changed in place; ids → the ids). */
export function renderBody(doc: AdfNode, format: BodyFormat, withIds = false): { body: Body; ids?: Ids } {
  if (format === "markdown") {
    const { markdown, lostFeatures } = adfToMarkdown(doc);
    return { body: { format, value: markdown, ...(lostFeatures.length ? { lossyConversion: true as const, lostFeatures } : {}) } };
  }
  const ids = withIds ? ensureIds(doc) : undefined;
  // Ids that are stored in the document are always shown: without them the HTML would not convert back to the same document.
  const { html, raw } = adfToHtml(doc, { ids: ids?.virtual, verify: true });
  return { body: { format, value: html, ...(raw.length ? { unconvertedNodes: raw } : {}) }, ids };
}

/** { format, value } or a bare string, as written by a caller → the content of a document. */
export function parseBody(body: unknown, fallback: BodyFormat = "html"): { doc: AdfNode; format: BodyFormat; virtualIds: Map<AdfNode, string> } {
  const b = typeof body === "string" ? { value: body } : (body as { format?: unknown; value?: unknown } | undefined);
  if (!b || typeof b !== "object" || typeof b.value !== "string") throw new BodyError('body must be { "format": "html" | "markdown", "value": "<the content>" }.');
  const format = formatOf(b.format, fallback);
  const r = format === "markdown" ? markdownToAdf(b.value) : htmlToAdf(b.value, "doc");
  if (r.errors.length)
    throw new BodyError(`Invalid ${format === "markdown" ? "content (from markdown)" : "HTML"}: ${r.errors.join("; ")}. ` +
      "Use the HTML patterns of the format guide (getContentFormatGuide); text that contains < or & is written as &lt; and &amp;.");
  return { doc: { type: "doc", version: 1, content: r.nodes }, format, virtualIds: r.virtualIds };
}
