import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeStatusKey, runClaudeRequest, type ClaudeStatus } from "../src/claude-cli.ts";
import { keychainBlocked, loggedOutHelp, setLoginHistorySource } from "../src/login-help.ts";
import { ClaudeStatusCache } from "../src/status-cache.ts";

const LOGGED_IN: ClaudeStatus = { available: true, loggedIn: true, subscription: true, plan: "team", command: "claude" };
const LOGGED_OUT: ClaudeStatus = { available: true, loggedIn: false, subscription: false, command: "claude" };
const ENV = { HOME: "/home/test" };

async function tempDir(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-claude-code-login-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A Claude Code stand-in whose `auth status` reports a logout, with or without a terminal. */
async function loggedOutClaude(directory: string): Promise<string> {
  const command = join(directory, "claude.mjs");
  await writeFile(command, `#!/usr/bin/env node\nconsole.log(JSON.stringify({ loggedIn: false, authMethod: "none" }));\nprocess.exit(1);\n`);
  await chmod(command, 0o755);
  return command;
}

test("the status file keeps when the login was last seen and since when it is missing", async (t) => {
  const path = join(await tempDir(t), "cache", "claude-code-status.json");
  const results = [LOGGED_IN, LOGGED_OUT, LOGGED_OUT, LOGGED_IN];
  let call = 0;
  const cache = new ClaudeStatusCache({ path, probe: async () => results[call++]!, liveTtlMs: 0 });
  const entry = async () => JSON.parse(await readFile(path, "utf8")).entries[claudeStatusKey(ENV)];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  await cache.revalidate(ENV);
  const loggedIn = await entry();
  assert.equal(loggedIn.lastLoggedInAt, loggedIn.checkedAt);
  assert.equal(loggedIn.loggedOutSince, undefined);

  await tick();
  await cache.revalidate(ENV);
  const firstLogout = await entry();
  assert.equal(firstLogout.lastLoggedInAt, loggedIn.lastLoggedInAt);
  assert.equal(firstLogout.loggedOutSince, firstLogout.checkedAt);

  await tick();
  await cache.revalidate(ENV);
  const stillOut = await entry();
  assert.equal(stillOut.loggedOutSince, firstLogout.loggedOutSince, "the first logout time stays");
  assert.ok(stillOut.checkedAt > firstLogout.checkedAt);
  assert.deepEqual(cache.history(ENV), {
    lastLoggedInAt: loggedIn.lastLoggedInAt,
    loggedOutSince: firstLogout.loggedOutSince,
    statusFile: path,
  });

  await tick();
  await cache.revalidate(ENV);
  const backIn = await entry();
  assert.equal(backIn.loggedOutSince, undefined, "a login clears the logout");
  assert.ok(backIn.lastLoggedInAt > loggedIn.lastLoggedInAt);
});

test("a status file from before the history fields still dates the logout", async (t) => {
  const path = join(await tempDir(t), "claude-code-status.json");
  const checkedAt = Date.UTC(2026, 10, 30, 12, 9, 43);
  await writeFile(path, JSON.stringify({
    version: 1,
    entries: { [claudeStatusKey(ENV)]: { available: true, loggedIn: false, subscription: false, checkedAt } },
  }));
  const cache = new ClaudeStatusCache({ path, probe: async () => LOGGED_OUT });
  await cache.revalidate(ENV);
  assert.equal(cache.history(ENV).loggedOutSince, checkedAt);
});

test("the logout help gives the fix and the history", async () => {
  setLoginHistorySource(() => ({
    lastLoggedInAt: Date.UTC(2026, 10, 30, 12, 5, 0),
    loggedOutSince: Date.UTC(2026, 10, 30, 12, 9, 43),
    statusFile: "/agent/cache/claude-code-status.json",
  }));
  const help = await loggedOutHelp({ ...ENV, CLAUDE_CONFIG_DIR: "/home/test/.claude" });
  assert.match(help, /Claude Code is not logged in, so claude-code models cannot run\./u);
  assert.match(help, /Pi's \/login does not change it/u);
  assert.match(help, /run `claude auth login` in a terminal on this computer/u);
  assert.match(help, /last saw Claude Code logged in at 2026-11-30T12:05:00Z/u);
  assert.match(help, /logged out since 2026-11-30T12:09:43Z/u);
  assert.match(help, /\/agent\/cache\/claude-code-status\.json/u);
  // SSH variables alone are not the trap: a desktop session can inherit them.
  const sshVariables = await loggedOutHelp({ ...ENV, CLAUDE_CONFIG_DIR: "/home/test/.claude", SSH_CONNECTION: "1 2 3 4" });
  assert.equal(/refusing this process the login keychain/u.test(sshVariables), await keychainBlocked());
});

test("the keychain check answers false off macOS and when the keychain is reachable", { skip: process.platform === "darwin" && Boolean(process.env.SSH_CONNECTION) }, async () => {
  assert.equal(await keychainBlocked(), false);
});

test("a request with Claude Code logged out fails with the logout help", async (t) => {
  const directory = await tempDir(t);
  setLoginHistorySource(() => ({ statusFile: join(directory, "status.json") }));
  await assert.rejects(
    runClaudeRequest({
      model: "sonnet",
      frames: [],
      systemPrompt: "",
      manifest: [],
      extraBody: {},
      env: { PI_CLAUDE_CODE_COMMAND: await loggedOutClaude(directory), CLAUDE_CONFIG_DIR: directory },
    }),
    (error: Error) => {
      assert.match(error.message, /Claude Code is not logged in/u);
      assert.match(error.message, /`claude auth login`/u);
      assert.match(error.message, /status\.json/u);
      return true;
    },
  );
});

test("the provider keeps its models while Claude Code is logged out, and hides them when it is missing", async (t) => {
  const directory = await tempDir(t);
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalCommand = process.env.PI_CLAUDE_CODE_COMMAND;
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  t.after(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalCommand === undefined) delete process.env.PI_CLAUDE_CODE_COMMAND;
    else process.env.PI_CLAUDE_CODE_COMMAND = originalCommand;
  });
  const { createClaudeCodeProvider } = await import("../src/provider.ts");
  const check = (createClaudeCodeProvider() as unknown as {
    auth: { apiKey: { check(input: unknown): Promise<{ type: string; source?: string } | undefined> } };
  }).auth.apiKey.check;
  const input = { ctx: { env: async (name: string) => process.env[name] }, signal: new AbortController().signal };

  process.env.PI_CLAUDE_CODE_COMMAND = await loggedOutClaude(directory);
  const loggedOut = await check(input);
  assert.equal(loggedOut?.type, "api_key");
  assert.match(loggedOut?.source ?? "", /not logged in: run `claude auth login`/u);

  process.env.PI_CLAUDE_CODE_COMMAND = join(directory, "missing-claude");
  assert.equal(await check(input), undefined);
});
