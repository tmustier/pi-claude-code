import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getClaudeStatus } from "./claude-cli.ts";
import { loggedOutHelp } from "./login-help.ts";
import { PROVIDER_ID } from "./model-catalog.ts";
import { claudeCodeEnv, claudeStatusCache, createClaudeCodeProvider, revalidateClaudeStatus } from "./provider.ts";

/** Whether this session or the user's settings (model list, default, subagents) rely on claude-code models. */
function reliesOnClaudeCode(ctx: ExtensionContext): boolean {
  if (ctx.model?.provider === PROVIDER_ID) return true;
  try {
    return readFileSync(join(getAgentDir(), "settings.json"), "utf8").includes(`"${PROVIDER_ID}/`);
  } catch {
    return false;
  }
}

export default function claudeCodeExtension(pi: ExtensionAPI): void {
  pi.registerProvider(createClaudeCodeProvider());

  // Startup answered the auth check from the saved login status. Check for real
  // in the background and, if the status changed, have Pi check the provider
  // again so its models appear or disappear without a restart.
  // A logged-out Claude Code is reported once per session, with the fix, when
  // something relies on these models; requests fail with the same text.
  pi.on("session_start", (_event, ctx) => {
    void revalidateClaudeStatus()
      .then(async (changed) => {
        if (changed) await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: false });
        const env = claudeCodeEnv();
        const status = claudeStatusCache.current(env);
        if (status?.available && !status.loggedIn && reliesOnClaudeCode(ctx)) {
          ctx.ui.notify(await loggedOutHelp(env), "warning");
        }
      })
      .catch(() => {});
  });

  pi.registerCommand("claude-code-status", {
    description: "Check the Claude Code executable and subscription login",
    handler: async (_args, ctx) => {
      const env = claudeCodeEnv();
      const status = await getClaudeStatus(env, ctx.signal);
      if (status.available && !status.loggedIn && !status.diagnostic) {
        ctx.ui.notify(await loggedOutHelp(env), "error");
        return;
      }
      if (!status.available || !status.loggedIn) {
        ctx.ui.notify(status.detail ?? "Claude Code is not ready", "error");
        return;
      }
      const plan = status.plan ? ` (${status.plan})` : "";
      ctx.ui.notify(`Claude Code is installed and logged in${plan}`, "info");
    },
  });
}

export { createClaudeCodeProvider } from "./provider.ts";
export { streamClaudeCode } from "./stream.ts";
