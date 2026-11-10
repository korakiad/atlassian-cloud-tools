import * as vscode from "vscode";
import { AtlassianClient, AtlassianError } from "./core/client";
import { toResultParts } from "./core/format";
import { TOOLS, ToolDef } from "./core/tools";

const SECRET_KEY = "atlassianTools.apiToken";

export function activate(ctx: vscode.ExtensionContext) {
  const cfg = () => vscode.workspace.getConfiguration("atlassianTools");

  async function getClient(): Promise<AtlassianClient | { error: string }> {
    const siteUrl = cfg().get<string>("siteUrl", "").trim();
    const email = cfg().get<string>("email", "").trim();
    const apiToken = await ctx.secrets.get(SECRET_KEY);
    if (!siteUrl || !email || !apiToken)
      return { error: "Atlassian Tools is not configured. Ask the user to run the command 'Atlassian Tools: Set API Token'." };
    return new AtlassianClient({ siteUrl, email, apiToken, legacyDcUrls: cfg().get<string[]>("legacyDcUrls", []) });
  }

  const text = (s: string) => new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(s)]);

  for (const def of TOOLS as ToolDef[]) {
    ctx.subscriptions.push(vscode.lm.registerTool(def.name, {
      prepareInvocation(options) {
        const summary = def.describe(options.input ?? {});
        const firstLine = summary.split("\n")[0];
        if (def.readOnly) return { invocationMessage: firstLine };
        return {
          invocationMessage: firstLine,
          confirmationMessages: { title: def.displayName, message: new vscode.MarkdownString(summary) },
        };
      },
      async invoke(options, token) {
        const client = await getClient();
        if ("error" in client) return text(JSON.stringify({ ok: false, reason: "not_configured", guidance: client.error }));
        const ac = new AbortController();
        const sub = token.onCancellationRequested(() => ac.abort());
        try {
          const result = await def.run(client, options.input ?? {}, ac.signal);
          const parts = toResultParts(result, cfg().get<number>("maxChars", 0));
          return new vscode.LanguageModelToolResult(parts.map((p) => new vscode.LanguageModelTextPart(p)));
        } catch (e) {
          if (e instanceof AtlassianError)
            return text(JSON.stringify({ ok: false, status: e.status, error: e.message, guidance: e.guidance }));
          return text(JSON.stringify({ ok: false, error: String((e as Error)?.message ?? e) }));
        } finally {
          sub.dispose();
        }
      },
    }));
  }

  ctx.subscriptions.push(
    vscode.commands.registerCommand("atlassianTools.setToken", async () => {
      const c = cfg();
      let site = c.get<string>("siteUrl", "");
      if (!site) {
        site = (await vscode.window.showInputBox({ prompt: "Atlassian Cloud site URL", placeHolder: "https://yourcompany.atlassian.net",
          validateInput: (v) => (/^https:\/\/[^/]+\.atlassian\.net\/?$/.test(v.trim()) ? undefined : "Expected https://<name>.atlassian.net") })) ?? "";
        if (!site) return;
        await c.update("siteUrl", site.trim().replace(/\/+$/, ""), vscode.ConfigurationTarget.Global);
      }
      let email = c.get<string>("email", "");
      if (!email) {
        email = (await vscode.window.showInputBox({ prompt: "Atlassian account email" })) ?? "";
        if (!email) return;
        await c.update("email", email.trim(), vscode.ConfigurationTarget.Global);
      }
      const tokenUrl = "https://id.atlassian.com/manage-profile/security/api-tokens";
      const tok = await vscode.window.showInputBox({ prompt: `Paste your Atlassian API token (create one at ${tokenUrl})`, password: true, ignoreFocusOut: true });
      if (!tok) return;
      await ctx.secrets.store(SECRET_KEY, tok.trim());
      await vscode.commands.executeCommand("atlassianTools.testConnection");
    }),
    vscode.commands.registerCommand("atlassianTools.clearToken", async () => {
      await ctx.secrets.delete(SECRET_KEY);
      vscode.window.showInformationMessage("Atlassian API token removed.");
    }),
    vscode.commands.registerCommand("atlassianTools.testConnection", async () => {
      const client = await getClient();
      if ("error" in client) return vscode.window.showWarningMessage(client.error);
      try {
        const me = await client.request("GET", "/rest/api/3/myself");
        let wiki = "Confluence OK";
        try { await client.request("GET", "/wiki/api/v2/spaces", { query: { limit: 1 } }); } catch (e) { wiki = `Confluence: ${(e as Error).message}`; }
        vscode.window.showInformationMessage(`Connected as ${me.displayName} (${client.site}). Jira OK, ${wiki}.`);
      } catch (e) {
        const g = e instanceof AtlassianError ? ` ${e.guidance}` : "";
        vscode.window.showErrorMessage(`Atlassian connection failed: ${(e as Error).message}.${g}`);
      }
    }),
  );
}

export function deactivate() {}
