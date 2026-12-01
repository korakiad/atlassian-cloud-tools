// Edits addressed by node id, applied to the ADF tree itself. Only the node an edit names is touched: every other node of the
// document is sent back to Confluence exactly as it was read, without passing through HTML.
// The operation names and shapes are those of updateConfluenceContent in Atlassian's MCP server.
import { ATTRS, type AdfNode } from "./schema";
import { htmlToAdf } from "./fromHtml";
import { ensureIds, type Ids } from "./ids";

export interface Edit { name?: unknown; localId?: unknown; value?: unknown; arguments?: unknown }

/** unresolved: an id names no node (or the wrong kind of place). invalid: the edit itself is malformed, or its HTML is. */
export class EditError extends Error {
  constructor(public reason: "granular_edit_unresolved" | "validation_failed", message: string) { super(message); }
}

interface Found { node: AdfNode; parent: AdfNode; index: number }

function find(doc: AdfNode, ids: Ids, id: unknown, n: number): Found {
  if (typeof id !== "string" || !id) throw new EditError("validation_failed", `Edit ${n}: localId is required (the data-local-id of the node, from your last read).`);
  const target = ids.byId.get(id);
  let found: Found | undefined;
  const walk = (parent: AdfNode) => {
    for (let k = 0; !found && k < (parent.content?.length ?? 0); k++) {
      const c = parent.content![k];
      if (c === target) found = { node: c, parent, index: k }; else walk(c);
    }
  };
  if (target) walk(doc);
  if (!found) throw new EditError("granular_edit_unresolved", `Edit ${n}: no node has data-local-id "${id}" in the current content.`);
  return found;
}

const contains = (root: AdfNode, x: AdfNode): boolean => root === x || (root.content ?? []).some((c) => contains(c, x));

/** HTML → nodes for the inside of `parent`. New nodes must not reuse an id that another node of the document already has. */
function parse(html: unknown, parent: AdfNode, ids: Ids, n: number, leaving?: AdfNode): AdfNode[] {
  if (typeof html !== "string") throw new EditError("validation_failed", `Edit ${n}: value must be a string of HTML.`);
  if (parent.type !== "doc" && !ATTRS[parent.type])
    throw new EditError("validation_failed", `Edit ${n}: the target sits inside a "${parent.type}" node, which this tool carries as raw data and cannot edit inside. Replace that whole node instead.`);
  const r = htmlToAdf(html, parent.type);
  if (r.errors.length) throw new EditError("validation_failed", `Edit ${n}: ${r.errors.join("; ")}`);
  const strip = (x: AdfNode) => {
    const id = x.attrs?.localId;
    const owner = typeof id === "string" ? ids.byId.get(id) : undefined;
    if (owner && !(leaving && contains(leaving, owner))) { const { localId: _dropped, ...rest } = x.attrs!; x.attrs = rest; }
    (x.content ?? []).forEach(strip);
  };
  r.nodes.forEach(strip);
  for (const [node, id] of r.virtualIds) if (!ids.byId.has(id)) ids.virtual.set(node, id);
  return r.nodes;
}

const VALUE_OPS = new Set(["replaceNode", "insertNodeBefore", "insertNodeAfter", "appendNodeToEnd"]);
const OPS = [...VALUE_OPS, "deleteNode", "removeNodes", "moveNode", "setAttrs"];

/** Applies the edits in order to `doc` (changed in place). All or nothing: any error leaves the caller with nothing to save. */
export function applyEdits(doc: AdfNode, edits: Edit[], keep?: Map<AdfNode, string>): Ids {
  if (!Array.isArray(edits) || !edits.length) throw new EditError("validation_failed", "edits must be a non-empty array.");
  let ids = ensureIds(doc, keep);
  edits.forEach((e, k) => {
    const n = k + 1;
    if (!e || typeof e !== "object" || typeof e.name !== "string" || !OPS.includes(e.name))
      throw new EditError("validation_failed", `Edit ${n}: name must be one of ${OPS.join(", ")}.`);
    const args = (e.arguments && typeof e.arguments === "object" ? e.arguments : {}) as Record<string, unknown>;
    doc.content ??= [];
    switch (e.name) {
      case "replaceNode": {
        const t = find(doc, ids, e.localId, n);
        const nodes = parse(e.value, t.parent, ids, n, t.node);
        if (!nodes.length) throw new EditError("validation_failed", `Edit ${n}: value holds no content. To remove the node use deleteNode.`);
        // One node replaced by one node of the same kind is still "that node": it keeps its id, so a later edit can name it again.
        if (nodes.length === 1 && nodes[0].type === t.node.type && nodes[0].attrs?.localId === undefined && typeof t.node.attrs?.localId === "string")
          nodes[0].attrs = { ...nodes[0].attrs, localId: t.node.attrs.localId };
        t.parent.content!.splice(t.index, 1, ...nodes);
        break;
      }
      case "insertNodeBefore": case "insertNodeAfter": {
        const t = find(doc, ids, e.localId, n);
        const nodes = parse(e.value, t.parent, ids, n);
        t.parent.content!.splice(t.index + (e.name === "insertNodeAfter" ? 1 : 0), 0, ...nodes);
        break;
      }
      case "appendNodeToEnd": {
        const parent = e.localId === undefined || e.localId === null || e.localId === "" ? doc : find(doc, ids, e.localId, n).node;
        (parent.content ??= []).push(...parse(e.value, parent, ids, n));
        break;
      }
      case "deleteNode": {
        const t = find(doc, ids, e.localId, n);
        t.parent.content!.splice(t.index, 1);
        break;
      }
      case "removeNodes": {
        const list = args.localIds;
        if (!Array.isArray(list) || !list.length) throw new EditError("validation_failed", `Edit ${n}: removeNodes needs arguments.localIds (an array of data-local-id values).`);
        for (const id of list) { const t = find(doc, ids, id, n); t.parent.content!.splice(t.index, 1); }
        break;
      }
      case "moveNode": {
        const position = args.position === undefined || args.position === 0 || args.position === "after" ? "after" : args.position === "before" ? "before" : undefined;
        if (!position) throw new EditError("validation_failed", `Edit ${n}: moveNode arguments.position must be "after" (or 0) or "before".`);
        const t = find(doc, ids, e.localId, n), to = find(doc, ids, args.targetLocalId, n);
        if (contains(t.node, to.node)) throw new EditError("validation_failed", `Edit ${n}: a node cannot be moved next to itself or into itself.`);
        t.parent.content!.splice(t.index, 1);
        const at = to.parent.content!.indexOf(to.node);
        to.parent.content!.splice(at + (position === "after" ? 1 : 0), 0, t.node);
        break;
      }
      case "setAttrs": {
        const attrs = args.attrs;
        if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) throw new EditError("validation_failed", `Edit ${n}: setAttrs needs arguments.attrs (an object of ADF attribute names and values; null removes one).`);
        if ("localId" in attrs) throw new EditError("validation_failed", `Edit ${n}: setAttrs cannot change localId.`);
        const t = find(doc, ids, e.localId, n);
        // Confluence drops an attribute it does not know without saying so; a misspelt name would be answered "saved" and change nothing.
        const known = new Set([...Object.keys(ATTRS[t.node.type] ?? {}), ...Object.keys(t.node.attrs ?? {})]);
        const unknown = Object.keys(attrs).filter((key) => !known.has(key));
        if (unknown.length) throw new EditError("validation_failed", `Edit ${n}: a ${t.node.type} has no attribute ${unknown.map((u) => `"${u}"`).join(", ")}. ` +
          `Its attributes: ${[...known].filter((key) => key !== "localId").join(", ") || "none"}.`);
        const next: Record<string, any> = { ...t.node.attrs };
        for (const [key, v] of Object.entries(attrs)) { if (v === null) delete next[key]; else next[key] = v; }
        t.node.attrs = next;
        break;
      }
    }
    ids = ensureIds(doc, ids.virtual);
  });
  return ids;
}
