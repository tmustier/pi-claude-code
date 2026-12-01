import { execFile } from "node:child_process";

type Env = Record<string, string | undefined>;

/** What Pi's saved login checks know about one Claude Code installation and config. */
export interface LoginHistory {
  /** Last live check that found Claude Code logged in. */
  lastLoggedInAt?: number;
  /** Earliest live check in the current logged-out stretch that Pi knows about. */
  loggedOutSince?: number;
  /** File that records the checks. */
  statusFile?: string;
}

let historySource: ((env: Env) => LoginHistory | undefined) | undefined;

/** The provider registers its status cache here so request errors can report it. */
export function setLoginHistorySource(source: (env: Env) => LoginHistory | undefined): void {
  historySource = source;
}

const KEYCHAIN_SERVICE = "Claude Code-credentials";

/**
 * When macOS last changed Claude Code's saved login. Claude Code rewrites the
 * keychain item when it signs in, refreshes its token or clears its login, so a
 * time that matches a logout is the moment the login was lost. Reads the item's
 * attributes only, never the secret. Only for the default config directory,
 * whose item name is known.
 */
export function credentialChangedAt(env: Env, timeoutMs = 3_000): Promise<string | undefined> {
  if (process.platform !== "darwin" || env.CLAUDE_CONFIG_DIR || env.PI_CLAUDE_CODE_CONFIG_DIR) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE], { timeout: timeoutMs }, (_error, stdout) => {
      const match = /"mdat"<timedate>=0x[0-9A-F]+\s+"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/u.exec(String(stdout ?? ""));
      resolve(match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z` : undefined);
    });
  });
}

/**
 * Whether macOS refuses this process the login keychain, as it does over SSH;
 * Claude Code then reports a logout even when it is logged in. Tested directly,
 * because SSH variables also reach desktop programs started from an SSH session.
 */
export function keychainBlocked(timeoutMs = 3_000): Promise<boolean> {
  if (process.platform !== "darwin") return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("/usr/bin/security", ["show-keychain-info"], { timeout: timeoutMs }, (_error, _stdout, stderr) => {
      resolve(/User interaction is not allowed/u.test(String(stderr ?? "")));
    });
  });
}

const time = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");

/**
 * Explain a logged-out Claude Code to the person or agent that hit it: what
 * failed, the fix, and what is known about when the login was lost.
 */
export async function loggedOutHelp(env: Env): Promise<string> {
  const lines = [
    "Claude Code is not logged in, so claude-code models cannot run.",
    "This provider uses the Claude Code CLI's own login; Pi's /login does not change it.",
    "Fix: run `claude auth login` in a terminal on this computer, then run /claude-code-status in Pi and retry.",
  ];
  if (await keychainBlocked()) {
    lines.push(
      "macOS is refusing this process the login keychain (as it does over SSH), so Claude Code reports logged out " +
        "here even when it is logged in. Check, and log in, from a terminal on the Mac itself.",
    );
  }
  const history = historySource?.(env);
  if (history?.lastLoggedInAt) lines.push(`Pi last saw Claude Code logged in at ${time(history.lastLoggedInAt)}.`);
  if (history?.loggedOutSince) lines.push(`Pi has seen it logged out since ${time(history.loggedOutSince)}.`);
  const changed = await credentialChangedAt(env);
  if (changed) {
    lines.push(
      `macOS last changed Claude Code's saved login (keychain item "${KEYCHAIN_SERVICE}") at ${changed}; ` +
        "Claude Code rewrites it when it signs in, refreshes or loses its login.",
    );
  }
  if (history?.statusFile) lines.push(`Pi records its login checks in ${history.statusFile}.`);
  return lines.join("\n");
}
