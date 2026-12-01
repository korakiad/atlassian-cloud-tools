// How a tool result is handed to the chat client.

/** Above this size Copilot saves a tool result part to a file (chat.agent.largeToolResultsToDisk, 8 KB) and reads it with read_file. */
const INLINE_MAX = 8000;
const LIFT_MIN = 2000;

/** Serialize a tool result in full, as one or two text parts.
 *  A large result has its longest text (a page body, a description) moved to a part of its own, as plain text:
 *  the client's file reader works by line, and inside JSON that text would be a single line.
 *  The text may sit at the top level or one level down (body.value, the shape Atlassian's own tools return).
 *  At most one text is moved, because Copilot keeps only one text file per tool call.
 *  maxChars > 0 brings back the old behaviour: one part, cut to that size. */
export function toResultParts(value: unknown, maxChars = 0): string[] {
  if (maxChars > 0) return [toResultText(value, maxChars)];
  const json = JSON.stringify(value);
  if (json.length <= INLINE_MAX || !value || typeof value !== "object" || Array.isArray(value)) return [json];
  const texts: Array<{ path: string[]; text: string }> = [];
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") texts.push({ path: [k], text: v });
    else if (v && typeof v === "object" && !Array.isArray(v))
      for (const [k2, v2] of Object.entries(v)) if (typeof v2 === "string") texts.push({ path: [k, k2], text: v2 });
  }
  const top = texts.sort((a, b) => b.text.length - a.text.length)[0];
  if (!top || top.text.length < LIFT_MIN) return [json];
  const note = `[${top.text.length} chars: the text that follows this JSON]`;
  const [k, k2] = top.path;
  const slim = k2 === undefined ? { ...value, [k]: note } : { ...value, [k]: { ...(value as any)[k], [k2]: note } };
  return [JSON.stringify(slim), top.text];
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
