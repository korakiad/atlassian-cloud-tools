// Minimal Atlassian Cloud REST client (Basic auth: email + API token). No VS Code dependency.

export interface ClientConfig {
  siteUrl: string; // https://company.atlassian.net
  email: string;
  apiToken: string;
  legacyDcUrls?: string[];
  maxChars?: number;
}

export class AtlassianError extends Error {
  constructor(public status: number, message: string, public guidance: string, public detail?: unknown) {
    super(message);
  }
}

const GUIDANCE: Record<number, string> = {
  400: "The request was rejected. Check the input values (JQL/CQL syntax, ids, field names).",
  401: "Authentication failed. The API token is missing, wrong, revoked or expired. Ask the user to run 'Atlassian Tools: Set API Token'.",
  403: "The account has no permission for this action, or the org blocks API tokens.",
  404: "Not found OR not visible to this account (Atlassian returns 404 for both). IDs from the old Data Center site do not exist on Cloud; use the operation resolveLegacyLink (through executeRead) or search by title/key.",
  409: "Conflict: the content was changed by someone else (version mismatch). Re-read it and retry.",
  410: "This endpoint was removed on Cloud.",
  429: "Rate limited by Atlassian. Wait and retry with fewer calls.",
};

/** For an answer that did not come from the Atlassian API (a redirect, a sign-in or proxy page). */
const NOT_API = "This answer did not come from the Atlassian API, so nothing was read and it is not known whether anything was saved. " +
  "The site URL may be wrong, or a proxy or sign-in page answered instead. " +
  "Ask the user to check the atlassianTools.siteUrl setting (normally https://<name>.atlassian.net).";

export type Query = Record<string, string | number | boolean | undefined | string[]>;

export class AtlassianClient {
  readonly site: string;
  private auth: string;
  private fieldCache?: Promise<Array<{ id: string; name: string; custom: boolean; schema?: { type?: string; custom?: string } }>>;

  constructor(public cfg: ClientConfig) {
    this.site = cfg.siteUrl.replace(/\/+$/, "");
    this.auth = "Basic " + Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString("base64");
  }

  /** body = JSON payload; form = multipart upload (attachments). Give one or neither. */
  async request<T = any>(method: string, path: string, opts: { query?: Query; body?: unknown; form?: FormData; signal?: AbortSignal } = {}): Promise<T> {
    const url = new URL(this.site + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined) continue;
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
      else url.searchParams.set(k, String(v));
    }
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method,
        signal: opts.signal,
        // The API never answers with a redirect. Following one ends on a sign-in or proxy page that answers 200.
        redirect: "manual",
        headers: {
          Authorization: this.auth,
          Accept: "application/json",
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          "X-Atlassian-Token": "no-check",
        },
        // multipart: fetch sets Content-Type with the boundary itself
        body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
      });
      if (res.status === 429 && attempt < 2) {
        const wait = Math.min(Number(res.headers.get("Retry-After") ?? "2"), 10) * 1000;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => undefined);
        throw new AtlassianError(res.status || 302, `Redirected${redirectTarget(res, url)} instead of answering the API call`, NOT_API);
      }
      const text = await res.text();
      let data: any = undefined, json = true;
      try { data = text.trim() ? JSON.parse(text) : undefined; } catch { data = text; json = false; }
      if (!res.ok) {
        throw new AtlassianError(res.status, extractMessage(data, res.statusText), GUIDANCE[res.status] ?? "Unexpected error from Atlassian.");
      }
      if (!json) {
        const type = res.headers.get("content-type")?.split(";")[0] || "an unknown content type";
        throw new AtlassianError(502, `Expected JSON from ${url.host} but got ${type}: ${extractMessage(data, "").slice(0, 120)}`, NOT_API);
      }
      return data as T;
    }
  }

  /** Jira field list (cached). Custom field ids usually change after a DC→Cloud migration, so resolve by name. */
  fields() {
    this.fieldCache ??= this.request("GET", "/rest/api/3/field");
    return this.fieldCache;
  }

  async resolveFieldIds(namesOrIds: string[]): Promise<{ ids: string[]; names: Record<string, string>; unknown: string[] }> {
    const all = await this.fields();
    const ids: string[] = [], unknown: string[] = [], names: Record<string, string> = {};
    for (const n of namesOrIds) {
      const hit = all.find((f) => f.id === n) ?? all.find((f) => f.name.toLowerCase() === n.toLowerCase());
      if (hit) { ids.push(hit.id); names[hit.id] = hit.name; } else unknown.push(n);
    }
    return { ids, names, unknown };
  }
}

/** " to <origin + path>" of a redirect, without the query (it can carry tokens). Empty when the runtime hides it. */
function redirectTarget(res: Response, from: URL): string {
  const location = res.headers.get("location");
  if (!location) return "";
  try { const to = new URL(location, from); return ` to ${to.origin}${to.pathname}`; } catch { return ""; }
}

function extractMessage(data: any, fallback: string): string {
  if (!data) return fallback;
  if (typeof data === "string") return data.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || fallback;
  const parts: string[] = [];
  if (Array.isArray(data.errorMessages)) parts.push(...data.errorMessages);
  if (data.errors && !Array.isArray(data.errors) && typeof data.errors === "object")
    parts.push(...Object.entries(data.errors).map(([k, v]) => `${k}: ${v}`));
  if (Array.isArray(data.errors)) parts.push(...data.errors.map((e: any) => e.title ?? e.message ?? JSON.stringify(e)));
  if (data.message) parts.push(String(data.message).replace(/^[\w.]+Exception:\s*/, ""));
  return parts.filter(Boolean).join("; ") || fallback;
}
