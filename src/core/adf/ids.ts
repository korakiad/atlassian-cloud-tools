// Every node an agent can address carries an id (data-local-id in the HTML, attrs.localId in ADF).
// Confluence keeps the ids it is given, so once a page has been saved through this tool its ids stay the same from version
// to version. A node that has none yet gets one derived from its own content: the same document always gives the same ids,
// and after an edit elsewhere an id that was read earlier still names the same node or names nothing; it does not move to a neighbour.
import { createHash } from "crypto";
import { ATTRS, NO_ID, NO_STORED_ID, type AdfNode } from "./schema";

export interface Ids {
  /** Ids of nodes whose id is not stored in the document. */
  virtual: Map<AdfNode, string>;
  /** Every id → its node. */
  byId: Map<string, AdfNode>;
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex");

/** Gives every addressable node an id. Stored ids are written into attrs.localId (the document is changed in place);
 *  an id that is empty or already used earlier in the document is replaced. keep: ids to keep for nodes whose id is not stored. */
export function ensureIds(doc: AdfNode, keep?: Map<AdfNode, string>): Ids {
  const byId = new Map<string, AdfNode>(), virtual = new Map<AdfNode, string>();
  const need: AdfNode[] = [];
  const hashes = new Map<AdfNode, string>();
  const walk = (n: AdfNode): string => {
    const kids = (n.content ?? []).map(walk);
    const { localId: _ignored, ...attrs } = n.attrs ?? {};
    const h = sha(JSON.stringify([n.type, Object.keys(attrs).sort().map((k) => [k, attrs[k]]), n.marks ?? 0, n.text ?? 0, kids]));
    hashes.set(n, h);
    return h;
  };
  walk(doc);
  const visit = (n: AdfNode) => {
    if (n.type !== "doc" && ATTRS[n.type] && !NO_ID.has(n.type)) {
      const stored = NO_STORED_ID.has(n.type) ? keep?.get(n) : n.attrs?.localId;
      if (typeof stored === "string" && stored !== "" && !byId.has(stored)) {
        byId.set(stored, n);
        if (NO_STORED_ID.has(n.type)) virtual.set(n, stored);
      } else need.push(n);
    }
    for (const c of n.content ?? []) visit(c);
  };
  visit(doc);
  const seen = new Map<string, number>();
  for (const n of need) {
    const h = hashes.get(n)!;
    const k = seen.get(h) ?? 0;
    seen.set(h, k + 1);
    let id = sha(`${h}#${k}`).slice(0, 12);
    for (let salt = 1; byId.has(id); salt++) id = sha(`${h}#${k}#${salt}`).slice(0, 12);
    byId.set(id, n);
    if (NO_STORED_ID.has(n.type)) virtual.set(n, id);
    else n.attrs = { ...n.attrs, localId: id };
  }
  return { virtual, byId };
}
