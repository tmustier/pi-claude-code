import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureProcess, getClaudeStatus, type ClaudeStatus } from "../src/claude-cli.ts";
import { ClaudeStatusCache } from "../src/status-cache.ts";

// Reproduces the relevant distinction without an account or a network request:
// recent macOS Claude Code can print JSON but fail to exit with piped stdio.
test("macOS auth probe gives Claude Code a terminal and parses terminal-decorated JSON", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-auth-terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = join(root, "fake claude.mjs");
  await writeFile(command, `#!/usr/bin/env node
if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(73);
if (!process.argv.includes('--json')) process.exit(74);
process.stdout.write('\u001b[?25h');
console.log(JSON.stringify({loggedIn: true, subscriptionType: 'team'}));
process.stdout.write('\u001b[?25h\u001b]9;4;0;\u0007');
`);
  await chmod(command, 0o755);
  const status = await getClaudeStatus({ ...process.env, PI_CLAUDE_CODE_COMMAND: command });
  assert.equal(status.loggedIn, true);
  assert.equal(status.subscription, true);
  assert.equal(status.plan, "team");
  assert.equal(status.command, command);
});

test("timing out a macOS terminal probe also closes its Claude child", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-auth-terminal-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = join(root, "hang.mjs");
  const pidFile = join(root, "pid");
  await writeFile(command, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
if (!process.stdout.isTTY) process.exit(73);
writeFileSync(process.env.PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`);
  await chmod(command, 0o755);
  const env = { ...process.env, PID_FILE: pidFile } as Record<string, string>;
  await assert.rejects(captureProcess(command, [], env, undefined, 1000, true), /SIGKILL/);
  const pid = Number(await readFile(pidFile, "utf8"));
  // Closing script's PTY must deliver SIGHUP to its separate-session child.
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.kill(pid, "SIGKILL");
  assert.fail("terminal probe left a live child after timeout");
});

test("status JSON without a boolean loggedIn is a diagnostic, not logout", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-auth-invalid-status-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = join(root, "invalid.mjs");
  await writeFile(command, `#!/usr/bin/env node
console.log(JSON.stringify({ loggedIn: 'true', subscriptionType: 'team' }));
`);
  await chmod(command, 0o755);
  const status = await getClaudeStatus({ ...process.env, PI_CLAUDE_CODE_COMMAND: command });
  assert.equal(status.diagnostic, true);
  assert.match(status.detail!, /status check failed/);
});

const loggedIn: ClaudeStatus = { available: true, loggedIn: true, subscription: true, plan: "team" };
const failed: ClaudeStatus = {
  available: true, loggedIn: false, subscription: false, diagnostic: true,
  detail: "Claude Code status check failed: timed out",
};

test("a diagnostic does not overwrite the saved login or hide models after background revalidation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-auth-cache-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "status.json");
  const env = { HOME: root };
  await new ClaudeStatusCache({ path, probe: async () => loggedIn }).check(env);
  const before = await readFile(path, "utf8");
  const cache = new ClaudeStatusCache({ path, probe: async () => failed });
  assert.equal((await cache.check(env)).loggedIn, true);
  await assert.rejects(cache.revalidate(env), /timed out/);
  assert.equal((await cache.check(env)).loggedIn, true);
  assert.equal(await readFile(path, "utf8"), before);
});

test("an initial diagnostic is not persisted and the next check can recover", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-auth-cache-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "status.json");
  const env = { HOME: root };
  let calls = 0;
  const cache = new ClaudeStatusCache({
    path, probe: async () => ++calls === 1 ? failed : loggedIn,
  });
  await assert.rejects(cache.check(env), /timed out/);
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal((await cache.check(env)).loggedIn, true);
  assert.equal(calls, 2);
});
