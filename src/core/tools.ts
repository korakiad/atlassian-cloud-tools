// Single source of truth for every registered tool: manifest metadata (package.json) + implementation.
// The list follows the primary tools of Atlassian's own MCP server (Rovo MCP v2), re-implemented on the public REST API with the
// user's API token. Tools of that server that have no REST API behind them (Rovo search, Teamwork Graph, Loom) are not here.
import type { AtlassianClient } from "./client";
import { catalogTools } from "./catalog";
import { CONFLUENCE_TOOLS } from "./confluence";
import { JIRA_TOOLS } from "./jira";
import { obj, type ToolDef } from "./types";

export type { ToolDef } from "./types";

const SYSTEM_TOOLS: ToolDef[] = [
  {
    name: "atlassianUserInfo", displayName: "Atlassian: Current user", toolReferenceName: "atlassianUserInfo", readOnly: true,
    modelDescription: "The current user's Atlassian account: accountId, display name, email. Use the accountId for \"me\" in assignments and mentions.",
    inputSchema: obj({}),
    describe: () => "Read the current Atlassian user",
    async run(c: AtlassianClient, _i, signal) {
      const me = await c.request("GET", "/rest/api/3/myself", { signal });
      return { accountId: me.accountId, displayName: me.displayName, email: me.emailAddress, timeZone: me.timeZone };
    },
  },
  {
    name: "getAccessibleAtlassianResources", displayName: "Atlassian: Site", toolReferenceName: "getAccessibleAtlassianResources", readOnly: true,
    modelDescription: "The Atlassian site these tools work on (url, name, cloudId). The tools always use this one site, set by the user in the extension settings, so no cloudId has to be passed to them.",
    inputSchema: obj({}),
    describe: () => "Read the configured Atlassian site",
    async run(c: AtlassianClient, _i, signal) {
      const info = await c.request("GET", "/_edge/tenant_info", { signal }).catch(() => undefined);
      return [{ id: info?.cloudId, url: c.site, name: new URL(c.site).host.split(".")[0] }];
    },
  },
];

export const TOOLS: ToolDef[] = [...CONFLUENCE_TOOLS, ...JIRA_TOOLS, ...SYSTEM_TOOLS, ...catalogTools(() => TOOLS)];
