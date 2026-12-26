# About this fork

This is a fork of [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code). Its `main` branch is upstream `main` plus the fixes listed below, which upstream has not merged yet. [Vibes](https://github.com/tmustier/vibes) installs `main`, pinned to an exact commit.

When upstream merges an equivalent fix, drop it from this branch. When upstream has merged all of them, point Vibes back at upstream.

## The fixes

| Fix | Upstream | Why |
| --- | --- | --- |
| Share one `claude auth status` across Pi's startup checks, and reuse the saved login | [PR #29](https://github.com/earendil-works/pi-claude-code/pull/29), fixes [#60](https://github.com/earendil-works/pi-claude-code/issues/60) | Pi ran 16 login checks per start, 12 at once. A check slower than Pi's 15-second limit crashed Pi with `DOMException [TimeoutError]`. |
| Don't let a failed login check overwrite a confirmed login | Not proposed | A timeout or unreadable answer from `claude auth status` is not a logout. |
| Keep the models listed while Claude Code is logged out, and fail with the login fix, the login history and a warning about keychain access | Not proposed | Hidden models made Pi say "use /login" and sent fallbacks to `anthropic/...`. Some Macs lost their Claude Code login without explanation; the history helps find the cause. |
| Keep both image scale notes when Claude Code downscales an image Pi had already resized | [PR #58](https://github.com/earendil-works/pi-claude-code/pull/58); upstream's [#47](https://github.com/earendil-works/pi-claude-code/pull/47) covers the single-note case | With two notes on the wire, the turn failed with `Claude Code request lost a text block in user message N`. |
| Send at most 4 `cache_control` markers, counting and removing them on content blocks only | [PR #76](https://github.com/earendil-works/pi-claude-code/pull/76); upstream's [#33](https://github.com/earendil-works/pi-claude-code/pull/33) covers the cases it has seen | A fifth marker fails the request with HTTP 400. A tool argument or schema property named `cache_control` is data and is left alone. |
| Give the turn relay's upstream connections a 5-second address-family timeout and a `timeout` handler | Not proposed | Node's 500 ms default gave up on IPv4 before macOS retried, which turned brief Wi-Fi drops into `ETIMEDOUT`. Stalled sockets also stayed open. |
| Honour `cacheRetention: "none"` | Not proposed | One-off requests, such as summaries and predictions, should not write a one-hour cache entry. |
| Declare the 1-hour prompt cache lifetime on every model | Not proposed | Requests always use a 1-hour cache, but the models declared 5 minutes, so Pi's cache warmer refreshed it far more often than needed. |
| Keep the warm Claude Code process across tool calls, and serve the tool list from the turn relay instead of a separate MCP process | Not proposed | Each tool call used to start a new `claude` process (250 to 330 MB) and an MCP child (about 55 MB). Measured over 9 requests with 7 tool calls: 1 Claude process instead of 8, about half the peak memory, and about 25% faster. |
| Close a warm process after 5 idle minutes rather than 5 minutes after it started, and keep one per conversation | Not proposed | Once processes survived tool calls, the age limit restarted active conversations every 5 minutes, and a third conversation could push out another's process. |
| Give Claude versions newer than Pi's catalog the window, prices and capabilities of the version before them, and assume 400k tokens for unknown families | Not proposed | Models missing from Pi's catalog got a 200k window, so Opus 5.6 sessions compacted at a fifth of the real 1M. A new version now needs no change here. If a model's real window is smaller, Anthropic's "prompt is too long" error makes Pi compact and retry. |
| Route built-in models by exact ID | Not proposed | `claude-opus-5-5` was sent as `opus` until discovery ran, so it silently ran Opus 5.6 once that was released. |
| Send Claude Code's own notes as a fresh process would: only after the newest message | Not proposed; extends upstream's [#35](https://github.com/earendil-works/pi-claude-code/pull/35) | A process running at midnight adds "The date has changed. Today's date is now ..." mid-conversation and keeps it there. A restarted process has no note at that position, so the request differed from there and the prompt cache was lost. Upstream's fix matches only the wording a fresh process uses. |
| Hand Pi's `onPayload` and `onResponse` hooks the final request and the response status | Not proposed; upstream's [#97](https://github.com/earendil-works/pi-claude-code/pull/97) and [#98](https://github.com/earendil-works/pi-claude-code/pull/98) are related | Pi's own providers do this. Without it, extensions on `before_provider_request` never saw a Claude Code request, so Cachemire could not say why a cache read fell. |
| Send a turn's request again, up to twice, when Anthropic's end rejects the upload before it arrives whole (a TLS `bad record mac` alert, or a broken pipe or reset while still sending) | Not proposed | A network path that corrupts uploads made 2 to 4% of requests fail, more on long conversations with images, and each failure restarted the Claude Code process. The request cannot have been acted on, so the same bytes go out on a new connection. A connection that drops after the whole request was delivered is not resent. |
| `tests/live-replay.test.ts`: compare a restarted process and a side request with the running process, using the installed Claude Code | Not proposed | Closing idle processes is free only if a restart sends the same request. The other tests use a fake Claude Code and missed that replays lost their thinking, which cost about a third of one long session. |

## Dropped

- The macOS login check in a temporary terminal (25 December 2026). `claude auth status --json` returns in under 0.1 s with piped output on Claude Code 2.1.354 and 2.1.358; the hang was on 2.1.332.
- `cacheReadPrefix` (25 December 2026). Side requests now copy the conversation's request in `onPayload`, which also covers tools hidden from the model. Callers leave out the session ID to get a one-shot process.

## Updating from upstream

Merge upstream into `main`. Don't rebase.

Vibes and copies of it pin this package to an exact commit, not to the branch. A merge adds to the history, so every commit that has been pinned stays on `main`. A rebase rewrites the history: the pinned commits are no longer on any branch, GitHub may stop serving them, and installs of a setup that still pins one would fail.

```sh
git remote add upstream https://github.com/earendil-works/pi-claude-code.git  # once
git fetch upstream
git merge upstream/main
npm test && npm run check
PI_CLAUDE_CODE_LIVE_TESTS=1 npm test   # needs a logged-in Claude Code; uses no tokens
git push
```

`npm test` needs Node 22 to 25. Node 26 removed `--experimental-transform-types`; there, run `node --import jiti/register --test tests/*.test.ts` with jiti from any checkout that has it (`extension-loading.test.ts` then needs plain `node --test`).

Vibes moves its pin to the new commit after its own tests pass. When upstream merges one of the fixes above, remove its row from this table.
