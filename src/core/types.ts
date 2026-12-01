// Shapes shared by every tool. The tool list follows Atlassian's own MCP server: a few primary tools that are registered with
// the chat client, and a catalog of further operations reached through discover + executeRead / executeWrite / executeDestructive.
import { AtlassianError, type AtlassianClient } from "./client";

export interface ToolDef<I = any> {
  name: string;
  displayName: string;
  toolReferenceName: string;
  modelDescription: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  /** Short human summary used for progress / confirmation. */
  describe(input: I): string;
  run(c: AtlassianClient, input: I, signal?: AbortSignal): Promise<unknown>;
}

export interface InputDef { name: string; type: string; required?: boolean; description: string; enum?: string[] }

/** An operation of the catalog. tier decides which execute tool runs it (and so whether the user is asked first). */
export interface Operation<I = any> {
  name: string;
  product: "confluence" | "jira" | "system";
  tier: "read" | "write" | "destructive";
  description: string;
  inputs: InputDef[];
  /** Short human summary for the confirmation of a write. */
  describe?(input: I): string;
  run(c: AtlassianClient, input: I, signal?: AbortSignal): Promise<unknown>;
}

export const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
export const N = (description: string, extra: Record<string, unknown> = {}) => ({ type: "number", description, ...extra });
export const B = (description: string) => ({ type: "boolean", description });
export const O = (description: string, extra: Record<string, unknown> = {}) => ({ type: "object", description, ...extra });
export const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
export const inp = (name: string, type: string, description: string, required = false, values?: string[]): InputDef =>
  ({ name, type, description, ...(required ? { required } : {}), ...(values ? { enum: values } : {}) });

export const clamp = (v: unknown, lo: number, hi: number, def: number) => {
  const n = v === undefined || v === null || v === "" ? def : Number(v);
  return Math.min(Math.max(Number.isFinite(n) ? n : def, lo), hi);
};

export const cursorOf = (r: any): string | undefined =>
  r?._links?.next ? new URL("https://x" + r._links.next).searchParams.get("cursor") ?? undefined : undefined;

export const bad = (message: string, guidance = "") => new AtlassianError(400, message, guidance);

/** An input given under either of its spellings (the catalog of Atlassian's server mixes content-id and contentId). */
export const pick = (i: any, ...names: string[]): any => { for (const n of names) if (i?.[n] !== undefined && i[n] !== null && i[n] !== "") return i[n]; return undefined; };
