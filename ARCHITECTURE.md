# Architecture

This document explains how pi-claude-code works internally. For installation
and usage, see [README.md](README.md).

## Overview

The extension registers a Pi provider that routes all Claude model
communication through the official Claude Code CLI. It talks to Claude Code
through Claude Code's native `stream-json` protocol and translates streamed
responses back into Pi's message format.

Pi remains responsible for conversation history, approvals, compaction, and tool
execution. The extension exposes Pi's tools to Claude Code through an inert MCP
inventory, served over HTTP by the worker's turn relay (below) rather than by a
separate MCP server process. Claude can request a tool, but Claude Code cannot
execute it: in `dontAsk` permission mode it denies the call itself, and the
relay's MCP endpoint would also refuse it. The request is returned to Pi instead.

## Authentication

Claude Code owns and stores its credentials. The extension does not read its
credential files, refresh its tokens, or persist them. Authenticated request
headers do pass transiently through the local turn relay described below.

The provider has an ambient API-key-style auth method without a login flow. Its
`check()` runs `claude auth status`. It hides the models only when Claude Code
is missing. While Claude Code is logged out it still reports the provider as
configured, so requests reach the worker's login check and fail with
`loggedOutHelp()` (`src/login-help.ts`): the fix, plus when Pi last saw a login,
since when it has seen a logout, the macOS keychain item's modification time
and a warning when macOS refuses the process its login keychain (as over SSH). Hiding the models instead made Pi report "no API key, use
/login" and subagents report an unknown model, neither of which says what to do.
Pi awaits this check before startup finishes and runs it several times while
starting, so `check()` goes through a stale-while-revalidate cache
(`src/status-cache.ts`). Concurrent checks share one `claude auth status`
process. A logged-in result is saved to `<agent dir>/cache/claude-code-status.json`
(only the logged-in flag and plan, never credentials), and the next start
answers from it without waiting for Claude Code. On `session_start` the
extension runs the real check in the background; if the result differs from
what Pi was told, it calls `modelRegistry.refresh()` for the provider so the
models appear or disappear without a restart. A saved logged-out status is not
trusted, so a new login is picked up on the next start.
Requests resolve to a placeholder key. It reports Claude
subscription logins as OAuth-shaped auth so that Pi labels list-price accounting
as a subscription. The provider also declares an `oauth` method, marked
`isSubscription`, only so Pi's subscription-aware UI works. Its `login()` never
starts a flow; it tells the user to run `claude auth login`.

Claude Code child processes do not inherit `ANTHROPIC_API_KEY`. The parent
environment is unchanged. Inherited auth-token, proxy, Bedrock, Vertex, and
Foundry overrides are still rejected to avoid silently changing authentication
or billing.

## Usage-credit guard

Claude Code emits a `rate_limit_event` for each turn. If it reports
`isUsingOverage`, the response was charged to usage credits rather than plan
limits, and the turn fails with a non-retryable `Claude Code billing` error
unless `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS` is set. Upstream rejections that
ask for usage credits (for example third-party app classification) are
rewritten into the same kind of error. The latest rate-limit status is attached
to the assistant message as a `claude-code.rate-limit` diagnostic.

## Process reuse

Linear conversations may reuse a warm Claude Code process. Only exact linear
continuations reuse one: the new request must be the last one plus its reply
and one new user or tool-result message. Branches, edits, configuration
changes, and errors fall back to a fresh process, which replays Pi's full
conversation. Each conversation keeps at most one warm process, which closes
after five minutes unused. A request without a session ID, such as a side
question about a conversation, runs on a one-shot process and leaves the warm
processes alone. To read the conversation's cache, a side request copies the
conversation's last request in Pi's `onPayload` hook and adds its question.

Tool calls continue on the warm process too. After a tool call, Claude Code's
own history holds its denial of the inert MCP call as the tool result, and the
next frame adds Pi's real result. That hidden history never reaches Anthropic:
the relay rebuilds every user message, tool results included, from Pi's
history before forwarding (see below). If the warm process's request no longer
lines up with Pi's history, the relay fails the turn before anything is sent,
and the turn is replayed once on a fresh process.

The five-minute limit is safe only while a fresh process sends the request the
warm one would have sent: Anthropic keeps the prompt cache for an hour, so a
restart that changes the request loses cache that was still there. Fake
processes cannot show this, because Claude Code decides what to keep of a
replayed history and it updates itself. `tests/live-replay.test.ts` checks it
against the installed Claude Code and a local stand-in for Anthropic, for a
restarted process and for a side request, over thinking, redacted thinking,
parallel tool calls, an image result and an error result:

```sh
PI_CLAUDE_CODE_LIVE_TESTS=1 npm test
```

It uses no tokens. Run it after Claude Code updates. Last verified with Claude
Code 2.1.358.

## Local turn relay

Each Claude Code worker receives an `ANTHROPIC_BASE_URL` that points to a
random, loopback-only HTTP route owned by this extension.

The relay exists because Pi, rather than Claude Code, owns the agent loop and
tool execution. In particular, it:

- forwards exactly one Anthropic Messages request for each Pi turn and rejects
  additional native recovery attempts. Claude Code can otherwise issue another
  generation after an inert MCP tool call, even with one turn and HTTP retries
  disabled;
- captures and streams the first upstream response before Claude Code processes
  it, preserving signed thinking, tool arguments, usage, and the native stop
  reason. This lets Pi retain a valid tool request even when Claude Code later
  reports an `error_max_turns` boundary or a synthetic recovery error;
- rebuilds every user message from Pi's own history. Claude Code adds
  reminders to user messages and tool results (auto-memory, CLAUDE.md, the
  account email, attachments). The relay matches Pi's blocks to Claude Code's
  in order and drops the rest. It keeps Claude Code's copies of images, because
  it may have downscaled them and added a note on how to map coordinates back
  to the original. Workers also disable auto-memory and CLAUDE.md loading, so
  those reminders are not created in the first place. If a request no longer
  lines up with Pi's history, the turn fails rather than sending a guess;
- relies on replayed assistant frames carrying the model that answered
  (`responseModel`, recorded from `message_start`, else Pi's stored
  `message.model`). Claude Code drops signed thinking from replayed turns it
  cannot attribute to the running model (no tag, `default`, or another
  model), so without the tag every step re-reasons from scratch. Because the
  tag passes that filter, `prepareMessages` is the only guard against
  replaying another model's signatures. Symptom if a future Claude Code
  changes this: requests carry no thinking in their history and runs take
  more, smaller steps;
- records Claude Code's initial native system messages (environment, date),
  then restores their stable layout during full-history replay. It lays out
  Claude Code's later notes as a fresh process would send them: only after the
  newest message. A running process keeps a note where the turn that produced
  it ended (the date changing, a nudge after parallel tool calls), and a
  restarted one has none there, so earlier notes are dropped and the newest
  date is restated at the end, so warm and fresh turns share a prefix. It also
  adjusts cache breakpoints so tool rounds do not continually invalidate the
  prompt-cache prefix, and keeps the final breakpoint off trailing system
  messages;
- injects supported mid-conversation tool additions and removals at their
  original assistant boundaries and adds the corresponding Anthropic beta
  header;
- hands Pi's `onPayload` hook the rewritten request before sending it, and
  Pi's `onResponse` hook the response status and headers, as Pi's own providers
  do. Extensions on `before_provider_request` therefore see what Anthropic
  receives, and a payload they return replaces it; and
- ties cancellation to the active upstream socket as well as the Claude Code
  process.

## Tool schemas

Tool schemas are normalized for Claude Code. Nullable variants and schema
composition such as `oneOf`, `allOf`, and `anyOf` may be simplified or removed.

Tool names outside `[A-Za-z0-9_-]{1,50}` get a stable alias in Claude Code's
inventory and history. Pi receives calls under the original tool name.

Exact mid-conversation tool additions and removals, including prompt-cache
preservation, work only on supported models. Other cases fall back to the
current tool state and may lose prompt-cache reuse.
