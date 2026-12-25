import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getClaudeStatus, type ClaudeStatus } from "../src/claude-cli.ts";
import { ClaudeStatusCache } from "../src/status-cache.ts";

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
