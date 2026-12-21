# About this fork

This is a fork of [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code). Its `main` branch is upstream `main` plus the fixes listed below, which upstream has not merged yet. [Vibes](https://github.com/tmustier/vibes) installs `main`, pinned to an exact commit.

When upstream merges an equivalent fix, drop it from this branch. When upstream has merged all of them, point Vibes back at upstream.

## The fixes

| Fix | Upstream | Why |
| --- | --- | --- |
| Share one `claude auth status` across Pi's startup checks, and reuse the saved login | [PR #29](https://github.com/earendil-works/pi-claude-code/pull/29), fixes [#60](https://github.com/earendil-works/pi-claude-code/issues/60) | Pi ran 16 login checks per start, 12 at once. A check slower than Pi's 15-second limit crashed Pi with `DOMException [TimeoutError]`. |
| Run the macOS login check in a temporary terminal, and don't let a failed check overwrite a confirmed login | Not proposed | Claude Code 2.1.332 could hang after printing valid JSON when it had no terminal. |
| Keep the models listed while Claude Code is logged out, and fail with the login fix, the login history and a warning about keychain access | Not proposed | Hidden models made Pi say "use /login" and sent fallbacks to `anthropic/...`. Some Macs lost their Claude Code login without explanation; the history helps find the cause. |
| Answer orphaned tool calls and skip aborted turns before replay | [PR #39](https://github.com/earendil-works/pi-claude-code/pull/39), fixes [#49](https://github.com/earendil-works/pi-claude-code/issues/49) | Pressing Esc during a tool call, or Pi stopping while a command ran, left a tool call without a result. Every later request then failed with `tool_use ids were found without tool_result blocks`, and the session was stuck. |
| Keep Pi's image scale notes on replay, and send failed tool results as text | [PR #58](https://github.com/earendil-works/pi-claude-code/pull/58), fixes [#71](https://github.com/earendil-works/pi-claude-code/issues/71) | Screenshots carry an `[Image: original WxH, displayed at ...]` note. Replay consumed it, and every later turn failed with `Claude Code request lost a text block in user message N`. |
| Remove `cache_control` markers from messages that are not replayed, and send at most 4 | [PR #76](https://github.com/earendil-works/pi-claude-code/pull/76) | A system prompt update in the middle of a session added a fifth marker, and the request failed with HTTP 400. |
| Accept a plain-string first user message | [PR #78](https://github.com/earendil-works/pi-claude-code/pull/78) | When the first prompt starts with `/`, such as a dragged file path, Claude Code sends the message as a string, which failed with `Claude Code request is missing its initial user message`. |
| Give the turn relay's upstream connections a 5-second address-family timeout and a `timeout` handler | Not proposed | Node's 500 ms default gave up on IPv4 before macOS retried, which turned brief Wi-Fi drops into `ETIMEDOUT`. Stalled sockets also stayed open. |
| Honour `cacheRetention: "none"` | Not proposed | One-off requests, such as summaries and predictions, should not write a one-hour cache entry. |
| Optional `cacheReadPrefix: true` puts the last cache breakpoint at the end of the parent conversation | Not proposed | A side request about a conversation can then read the parent's cache without writing a new entry for its one-off question. |
| Declare the 1-hour prompt cache lifetime on every model | Not proposed | Requests always use a 1-hour cache, but the models declared 5 minutes, so Pi's cache warmer refreshed it far more often than needed. |
| Keep the warm Claude Code process across tool calls, and serve the tool list from the turn relay instead of a separate MCP process | Not proposed | Each tool call used to start a new `claude` process (250 to 330 MB) and an MCP child (about 55 MB). Measured over 9 requests with 7 tool calls: 1 Claude process instead of 8, about half the peak memory, and about 25% faster. |
| Close a warm process after 5 idle minutes rather than 5 minutes after it started, keep one per conversation, and run side requests on one-off processes | Not proposed | Once processes survived tool calls, the age limit restarted active conversations every 5 minutes, and a third conversation could push out another's process. |
| Give Claude versions newer than Pi's catalog the window, prices and capabilities of the version before them, and assume 400k tokens for unknown families | Not proposed | Models missing from Pi's catalog got a 200k window, so Opus 5.6 sessions compacted at a fifth of the real 1M. A new version now needs no change here. If a model's real window is smaller, Anthropic's "prompt is too long" error makes Pi compact and retry. |
| Route built-in models by exact ID | Not proposed | `claude-opus-5-5` was sent as `opus` until discovery ran, so it silently ran Opus 5.6 once that was released. |

## Updating from upstream

Merge upstream into `main`. Don't rebase.

Vibes and copies of it pin this package to an exact commit, not to the branch. A merge adds to the history, so every commit that has been pinned stays on `main`. A rebase rewrites the history: the pinned commits are no longer on any branch, GitHub may stop serving them, and installs of a setup that still pins one would fail.

```sh
git remote add upstream https://github.com/earendil-works/pi-claude-code.git  # once
git fetch upstream
git merge upstream/main
npm test && npm run check
git push
```

Vibes moves its pin to the new commit after its own tests pass. When upstream merges one of the fixes above, remove its row from this table.
