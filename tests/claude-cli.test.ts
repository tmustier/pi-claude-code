import assert from "node:assert/strict";
import * as http from "node:http";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  cachedClaudeProcessCount,
  closeClaudeProcesses,
  discoverClaudeModels,
  getClaudeStatus,
  rewriteInitialRequest,
  runClaudeRequest,
} from "../src/claude-cli.ts";
import type { NativeFrame } from "../src/native-types.ts";
import { createClaudeCodeProvider } from "../src/provider.ts";
import { prepareFrames } from "../src/transcript.ts";

type Block = Record<string, unknown>;
type WireMessage = { role: string; content: unknown };

const text = (value: string): Block => ({ type: "text", text: value });
const memory = "<system-reminder>[MEMORY.md contents]</system-reminder>";
const account = "<system-reminder># userEmail\nuser@example.com</system-reminder>";

/** Canonical frames for the non-system messages of a wire request without reminders. */
function framesFor(messages: WireMessage[]): NativeFrame[] {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      type: message.role as "user" | "assistant",
      message: { role: message.role as "user" | "assistant", content: structuredClone(message.content) as unknown[] },
    }));
}

function rewrite(
  wire: WireMessage[],
  frames: NativeFrame[],
  initialSystemMessages?: unknown[],
  injections?: Parameters<typeof rewriteInitialRequest>[3],
): WireMessage[] {
  const body = Buffer.from(JSON.stringify({ messages: wire }));
  return (JSON.parse(rewriteInitialRequest(body, frames, initialSystemMessages, injections).toString("utf8")) as {
    messages: WireMessage[];
  }).messages;
}

const withoutMarkers = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, child) => (key === "cache_control" ? undefined : child)));

/** Number of cache_control markers anywhere in a value. */
const count = (value: unknown): number =>
  Array.isArray(value)
    ? value.reduce((sum: number, child) => sum + count(child), 0)
    : value && typeof value === "object"
      ? Object.entries(value).reduce(
          (sum: number, [key, child]) => sum + (key === "cache_control" ? 1 : count(child)),
          0,
        )
      : 0;

test("uncached turns remove Claude Code and replay breakpoints without changing tool schemas", () => {
  const marker = { type: "ephemeral", ttl: "1h" };
  const marked = { ...text("prompt"), cache_control: marker };
  const schema = { type: "object", properties: { cache_control: { type: "string" } } };
  const messages = [{ role: "user", content: [marked] }, { role: "assistant", content: [text("ok")] }, { role: "user", content: [marked] }];
  const body = Buffer.from(JSON.stringify({
    cache_control: marker,
    system: [marked],
    tools: [{ name: "read", input_schema: schema, cache_control: marker }],
    messages,
  }));
  const initial = [{ role: "system", content: [{ ...text("context"), cache_control: marker }] }];
  const result = rewriteInitialRequest(body, framesFor(messages), initial, undefined, true);
  assert.deepEqual(JSON.parse(result.toString()), {
    system: [text("prompt")],
    tools: [{ name: "read", input_schema: schema }],
    messages: [
      { role: "user", content: [text("prompt")] },
      { role: "system", content: [text("context")] },
      { role: "assistant", content: [text("ok")] },
      { role: "user", content: [text("prompt")] },
    ],
  });
});

test("cacheReadPrefix marks the parent prefix instead of the side question", () => {
  const marker = { type: "ephemeral", ttl: "1h" };
  const schema = { type: "object", properties: { cache_control: { type: "string" } } };
  const toolInput = { cache_control: "argument" };
  const canonical = [
    { role: "user", content: [text("inspect")] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", signature: "sig" },
        { type: "tool_use", id: "t1", name: "mcp__pi__read", input: toolInput },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file" }, text("side question")] },
  ];
  const wire = structuredClone(canonical) as WireMessage[];
  wire.splice(1, 0, { role: "system", content: [text("environment")] });
  (wire.at(-1)!.content as Block[]).push({ ...text(account), cache_control: marker });
  wire.push({ role: "system", content: [{ ...text("date reminder"), cache_control: marker }] });
  const body = {
    tools: [{ name: "mcp__pi__read", input_schema: schema, cache_control: marker }],
    system: [{ ...text("prompt"), cache_control: marker }],
    messages: wire,
  };
  const initial = [{ role: "system", content: [{ ...text("environment"), cache_control: marker }] }];
  const prefixed = JSON.parse(
    rewriteInitialRequest(Buffer.from(JSON.stringify(body)), framesFor(canonical), initial, undefined, false, true)
      .toString("utf8"),
  ) as WirePayload;

  const question = prefixed.messages.findLast((message) => message.role === "user")!.content as Block[];
  assert.deepEqual(question, [
    { type: "tool_result", tool_use_id: "t1", content: "file", cache_control: marker },
    text("side question"),
  ]);
  assert.equal(count(prefixed.messages.at(-1)), 0);
  // Two of the keys named cache_control are data (a schema property and a tool argument), not markers.
  assert.equal(count(prefixed) - 2, 4);
  assert.deepEqual(prefixed.tools, body.tools);
  const replayedCall = (prefixed.messages.find((message) => message.role === "assistant")!.content as Block[])[1]!;
  assert.deepEqual(replayedCall.input, toolInput);

  // A question in its own message marks the end of the previous message, skipping thinking.
  const own = [canonical[0]!, canonical[1]!, { role: "user", content: [text("side question")] }];
  const ownPayload = JSON.parse(
    rewriteInitialRequest(Buffer.from(JSON.stringify({ messages: structuredClone(own) })), framesFor(own), undefined, undefined, false, true)
      .toString("utf8"),
  ) as WirePayload;
  const toolUse = (ownPayload.messages[1]!.content as Block[])[1]!;
  assert.deepEqual(toolUse.cache_control, marker);
  assert.deepEqual(toolUse.input, toolInput);
  assert.equal(count(ownPayload.messages[0]) + count(ownPayload.messages[2]), 0);

  // Without the option the question keeps the final breakpoint; uncaching still wins.
  const normal = JSON.parse(
    rewriteInitialRequest(Buffer.from(JSON.stringify(body)), framesFor(canonical), initial).toString("utf8"),
  ) as WirePayload;
  const normalUser = normal.messages.findLast((message) => message.role === "user")!.content as Block[];
  assert.deepEqual(normalUser.at(-1)?.cache_control, marker);
  assert.equal(count(normalUser[0]), 0);
  assert.equal(count(normal.messages.at(-1)), 0);
  const uncached = (prefix: boolean) =>
    rewriteInitialRequest(Buffer.from(JSON.stringify(body)), framesFor(canonical), initial, undefined, true, prefix).toString("utf8");
  assert.equal(uncached(true), uncached(false));
});

test("stabilizes Claude Code's native replay reminders and cache breakpoint", () => {
  const initialSystemMessages = [
    {
      role: "system",
      content: [
        {
          type: "text",
          text: "environment reminder\ndate reminder",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    },
  ];
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "old result" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "current result" }] },
  ];
  const current = [
    { role: "user", content: [text("changed reminder"), text("inspect")] },
    { role: "system", content: "environment reminder" },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text(account), text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "old result" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: `current result\n${account}` }] },
    {
      role: "system",
      content: [{ type: "text", text: "date reminder", cache_control: { type: "ephemeral", ttl: "1h" } }],
    },
  ];

  const rewritten = rewrite(current, framesFor(canonical), initialSystemMessages);
  assert.equal(rewritten.length, 8);
  assert.equal(((rewritten[1]?.content as Block[])[0]?.text as string), "environment reminder\ndate reminder");
  assert.equal((rewritten[1]?.content as Block[])[0]?.cache_control, undefined);
  assert.deepEqual(
    withoutMarkers(rewritten.filter((message) => message.role !== "system")),
    withoutMarkers(canonical),
  );
  assert.deepEqual((rewritten[5]?.content as Block[]).at(-1)?.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual((rewritten.at(-1)?.content as Block[]).at(-1)?.cache_control, { type: "ephemeral", ttl: "1h" });
});

test("keeps the prefix stable when the date reminder sits mid-history", () => {
  const environment = { role: "system", content: "environment reminder\nToday's date is 2026-11-08." };
  const date = { role: "system", content: "Today's date is 2026-11-08." };
  const inspect = { role: "user", content: [text("inspect")] };
  const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] };
  const reply = { role: "assistant", content: [text("done")] };
  const thanks = { role: "user", content: [text("thanks")] };
  const ok = { role: "assistant", content: [text("ok")] };
  const next = { role: "user", content: [text("next")] };

  // Claude Code appended the date after the tool result, and the process kept it there.
  const first = rewrite(
    [inspect, environment, call, result, date, reply, thanks],
    framesFor([inspect, call, result, reply, thanks]),
    [environment],
  );
  // A later fresh replay of the same history has no date at that position.
  const second = rewrite(
    [inspect, environment, call, result, reply, thanks, ok, next],
    framesFor([inspect, call, result, reply, thanks, ok, next]),
    [environment],
  );

  assert.deepEqual(withoutMarkers(second.slice(0, first.length)), withoutMarkers(first));
});

test("drops a repeated date reminder without captured system messages", () => {
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
    { role: "assistant", content: [text("done")] },
  ];
  const wire = [
    canonical[0]!,
    { role: "system", content: "environment reminder\nToday's date is 2026-11-08." },
    canonical[1]!,
    canonical[2]!,
    { role: "system", content: "Today's date is 2026-11-08." },
    canonical[3]!,
  ];
  const rewritten = rewrite(wire, framesFor(canonical));
  assert.deepEqual(
    rewritten.map((message) => message.role),
    ["user", "system", "assistant", "user", "assistant"],
  );
});

test("moves a new date reminder to the end so warm and fresh turns share a prefix", () => {
  const environment = { role: "system", content: "environment reminder\nToday's date is 2026-11-25." };
  const date = { role: "system", content: "Today's date is 2026-11-26." };
  const first = { role: "user", content: [text("first")] };
  const answer = { role: "assistant", content: [text("answer")] };
  const second = { role: "user", content: [text("second")] };
  const reply = { role: "assistant", content: [text("reply")] };
  const third = { role: "user", content: [text("third")] };
  const history = [first, answer, second, reply, third];

  // The first turn after midnight: Claude Code appends the new date.
  const before = rewrite([first, environment, answer, second, date], framesFor([first, answer, second]), [environment]);
  // A warm process keeps the reminder where that turn ended; a fresh one appends it again.
  const warm = rewrite([first, environment, answer, second, date, reply, third], framesFor(history), [environment]);
  const fresh = rewrite([first, environment, answer, second, reply, third, date], framesFor(history), [environment]);

  assert.deepEqual(warm, fresh);
  assert.deepEqual(withoutMarkers(warm.at(-1)), date);
  assert.deepEqual(withoutMarkers(warm.slice(0, before.length - 1)), withoutMarkers(before.slice(0, -1)));

  // The previous turn cached up to its last user message, which this turn marks too.
  const marked = (messages: WireMessage[]) =>
    messages.flatMap((message, index) =>
      Array.isArray(message.content) && message.content.some((block: Block) => block.cache_control) ? [index] : [],
    );
  assert.deepEqual(marked(before), [3]);
  assert.deepEqual(marked(warm), [3, 5]);
});

test("keeps only the newest date reminder and drops notes a fresh process would not have", () => {
  const environment = { role: "system", content: "environment reminder\nToday's date is 2026-11-25." };
  const canonical = [
    { role: "user", content: [text("first")] },
    { role: "assistant", content: [text("answer")] },
    { role: "user", content: [text("second")] },
    { role: "assistant", content: [text("reply")] },
    { role: "user", content: [text("third")] },
  ];
  const wire = [
    canonical[0]!,
    environment,
    canonical[1]!,
    canonical[2]!,
    { role: "system", content: [text("Today's date is 2026-11-26."), text("parallel tool nudge")] },
    canonical[3]!,
    canonical[4]!,
    { role: "system", content: "Today's date is 2026-11-27." },
  ];

  assert.deepEqual(withoutMarkers(rewrite(wire, framesFor(canonical), [environment])), [
    canonical[0],
    environment,
    canonical[1],
    canonical[2],
    // A fresh process would not have the earlier nudge here, so it is not sent from here either.
    canonical[3],
    canonical[4],
    { role: "system", content: "Today's date is 2026-11-27." },
  ]);
});

test("sends the same request from a running and a restarted process after the date changes", () => {
  // Claude Code 2.1.358, observed 2026-12-25: a process running at midnight adds this note where
  // that turn ended and keeps it there. A process started later says "Today's date is ..." at the end.
  const changed =
    "The date has changed. Today's date is now 2026-12-26. No need to announce the new date — the user's own clock shows it.";
  const environment = { role: "system", content: "environment reminder\nToday's date is 2026-12-25." };
  const first = { role: "user", content: [text("first")] };
  const answer = { role: "assistant", content: [text("answer")] };
  const second = { role: "user", content: [text("second")] };
  const reply = { role: "assistant", content: [text("reply")] };
  const third = { role: "user", content: [text("third")] };
  const history = [first, answer, second, reply, third];

  // The turn that crosses midnight: the note follows the newest message, after the final breakpoint.
  const crossing = rewrite(
    [first, environment, answer, second, { role: "system", content: [text(changed)] }],
    framesFor([first, answer, second]),
    [environment],
  );
  assert.deepEqual(withoutMarkers(crossing.at(-1)), { role: "system", content: [text(changed)] });

  const running = rewrite(
    [first, environment, answer, second, { role: "system", content: changed }, reply, third],
    framesFor(history),
    [environment],
  );
  const restarted = rewrite(
    [first, environment, answer, second, reply, third, { role: "system", content: "Today's date is 2026-12-26." }],
    framesFor(history),
    [environment],
  );
  assert.deepEqual(running, restarted);
  assert.deepEqual(withoutMarkers(running), [first, environment, answer, second, reply, third, { role: "system", content: "Today's date is 2026-12-26." }]);
  // What the crossing turn cached, up to its last user message, is still the start of the next request.
  assert.deepEqual(withoutMarkers(running.slice(0, crossing.length - 1)), withoutMarkers(crossing.slice(0, -1)));
});

test("strips reminders when the first user message carries none (issue #27)", () => {
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
  ];
  const wire = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text(memory), text(account), text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `result\n${memory}${account}` }] },
  ];
  // No captured system messages: stripping must not depend on them.
  assert.deepEqual(rewrite(wire, framesFor(canonical)), canonical);
  assert.deepEqual(
    withoutMarkers(
      rewrite(wire, framesFor(canonical), [{ role: "system", content: "environment reminder" }]).filter(
        (message) => message.role !== "system",
      ),
    ),
    canonical,
  );
});

test("accepts a string first user message from a slash-like prompt", () => {
  const prompt = "/tmp/photo.jpg what is this?";
  const canonical = [
    { role: "user", content: [text(prompt)] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
  ];
  const wire = [{ role: "user", content: prompt }, ...canonical.slice(1)];
  assert.deepEqual(withoutMarkers(rewrite(wire, framesFor(canonical))), canonical);
});

test("strips reminder tails from tool results whatever their separator or subset", () => {
  const canonicalResult = { type: "tool_result", tool_use_id: "t1", content: "result" };
  const frames = framesFor([
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [canonicalResult] },
  ]);
  for (const tail of [
    `\n${memory}\n${account}`,
    `\n\n${memory}\n\n${account}`,
    `\n\n${account}`,
    `\n${account}`,
    account,
  ]) {
    const rewritten = rewrite(
      [
        { role: "user", content: [text("inspect")] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `result${tail}` }] },
      ],
      frames,
    );
    assert.deepEqual((rewritten[2]?.content as Block[])[0]?.content, "result", JSON.stringify(tail));
  }
});

test("strips reminder blocks from text-array tool results and keeps Claude Code's images", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "original" } };
  const resized = { type: "image", source: { type: "base64", media_type: "image/png", data: "resized" } };
  const note = text("[Image: original 4000x4000, displayed at 2000x2000. Multiply coordinates by 2.00 to map to original image.]");
  const frames = framesFor([
    { role: "user", content: [text("look"), image] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [text("result"), image] }] },
  ]);
  const rewritten = rewrite(
    [
      { role: "user", content: [text(memory), text("look"), resized, note] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [text("result"), image, text(`\n${account}`)] },
          text(memory),
        ],
      },
    ],
    frames,
  );
  assert.deepEqual(rewritten[0]?.content, [text("look"), resized, note]);
  assert.deepEqual(rewritten[2]?.content, [
    { type: "tool_result", tool_use_id: "t1", content: [text("result"), image] },
  ]);
});

test("keeps a tool result whose canonical content already has an image scale note", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "shot" } };
  const resized = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "resized" } };
  const piNote = text(
    "[Image: original 2818x2398, displayed at 2000x1702. Multiply coordinates by 1.41 to map to original image.]",
  );
  const claudeNote = text(
    "[Image: original 2000x1702, displayed at 1568x1334. Multiply coordinates by 1.28 to map to original image.]",
  );
  const result = {
    type: "tool_result",
    tool_use_id: "t1",
    content: [text("Screenshot captured (2818x2398)"), image, piNote],
  };
  const frames = framesFor([
    { role: "user", content: [text("capture")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "surf_screenshot", input: {} }] },
    { role: "user", content: [result] },
  ]);

  // Identical content on the wire: must not steal Pi's own scale note and throw "lost a text block".
  const exactWire = rewrite(
    [
      { role: "user", content: [text("capture")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "surf_screenshot", input: {} }] },
      { role: "user", content: [structuredClone(result)] },
    ],
    frames,
  );
  assert.deepEqual(exactWire[2]?.content, [result]);

  // Same content on the wire with a trailing reminder: must not duplicate Pi's scale note.
  const reminderWire = rewrite(
    [
      { role: "user", content: [text("capture")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "surf_screenshot", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [text("Screenshot captured (2818x2398)"), image, piNote, text(`\n${account}`)],
          },
        ],
      },
    ],
    frames,
  );
  assert.deepEqual(reminderWire[2]?.content, [result]);

  // If Claude Code also downscales the image and inserts a second scale note on the wire,
  // keep Claude Code's downscaled image and note alongside Pi's canonical note.
  const doubleScaledWire = rewrite(
    [
      { role: "user", content: [text("capture")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "surf_screenshot", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [text("Screenshot captured (2818x2398)"), resized, claudeNote, piNote],
          },
        ],
      },
    ],
    frames,
  );
  assert.deepEqual(doubleScaledWire[2]?.content, [
    {
      type: "tool_result",
      tool_use_id: "t1",
      content: [text("Screenshot captured (2818x2398)"), resized, claudeNote, piNote],
    },
  ]);
});

test("lines up a failed tool result that had images with Claude Code's text-only copy", () => {
  const image = { type: "image" as const, data: "shot", mimeType: "image/png" };
  const frames = prepareFrames([
    { role: "user", content: "inspect", timestamp: 1 },
    {
      role: "assistant",
      api: "test",
      provider: "claude-code",
      model: "sonnet",
      content: [{ type: "toolCall", id: "t1", name: "codemode", arguments: {} }],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "codemode",
      content: [
        text("Script failed"),
        text("[Image saved to /tmp/shot.png]"),
        image,
        text("Script error: ENOENT"),
      ] as never,
      isError: true,
      timestamp: 3,
    },
  ]);
  const failed = (frames[2]!.message.content as Block[])[0]!;
  // Claude Code drops images from an error result with array content and joins its text into one block.
  const asSentByClaudeCode = (block: Block): Block => {
    if (block.is_error !== true || !Array.isArray(block.content)) return block;
    const content = block.content as Block[];
    if (content.every((item) => item.type === "text")) return block;
    const texts = content.filter((item) => item.type === "text").map((item) => item.text as string);
    return { ...block, content: texts.length ? [text(texts.join("\n\n"))] : [] };
  };
  const wire = [
    { role: "user", content: [text("inspect")] },
    structuredClone(frames[1]!.message),
    { role: "user", content: [asSentByClaudeCode(structuredClone(failed))] },
  ];
  assert.deepEqual(withoutMarkers(rewrite(wire, frames)[2]?.content), [failed]);
  assert.equal(failed.content, "Script failed\n[Image saved to /tmp/shot.png]\nScript error: ENOENT");
});

test("falls back to Pi's canonical tool result when Claude Code reshapes text around images", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "a" } };
  const canonicalResult = {
    type: "tool_result",
    tool_use_id: "t1",
    content: [text("Script failed\n"), text("[Image saved to a.png]"), image, text("Script error")],
  };
  const frames = framesFor([
    { role: "user", content: [text("run")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "run", input: {} }] },
    { role: "user", content: [canonicalResult] },
  ]);
  const rewritten = rewrite(
    [
      { role: "user", content: [text("run")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "run", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [text("Script failed\n[Image saved to a.png]"), image, text("Script error")],
          },
        ],
      },
    ],
    frames,
  );
  assert.deepEqual(rewritten[2]?.content, [canonicalResult]);
});

test("keeps Pi's own image scale note exactly once in a tool result", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "resized" } };
  const note = text("[Image: original 2400x1784, displayed at 2000x1487. Multiply coordinates by 1.20 to map to original image.]");
  const result = [text("Script completed\nOutput:\n"), text("[Image saved to /tmp/shot.jpg (image/jpeg, 57.1KB)]"), image, note, text("<console_output>done</console_output>")];
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: result }] },
  ];
  const withReminder = structuredClone(canonical);
  ((withReminder[2]!.content as Block[])[0]!.content as Block[]).push(text(`\n${account}`));
  for (const wire of [structuredClone(canonical), withReminder]) {
    const rewritten = rewrite(wire, framesFor(canonical));
    assert.deepEqual(withoutMarkers(rewritten), canonical);
    const content = (rewritten[2]?.content as Block[])[0]?.content as Block[];
    assert.equal(content.filter((block) => block.text === note.text).length, 1);
  }
});

test("keeps replaying a long session after Claude Code removes its oldest images", () => {
  // Claude Code caps the images in one request. Past the cap it removes the
  // oldest ones itself, so the request no longer holds every image Pi sent.
  const removed =
    "[media removed: request limit. You have already seen this, and what you concluded from it still stands. " +
    "It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don't re-read them all.]";
  const image = (data: string): Block => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const toolUse = (id: string): WireMessage => ({
    role: "assistant",
    content: [{ type: "tool_use", id, name: "read", input: {} }],
  });
  const frames = framesFor([
    { role: "user", content: [image("pasted-old"), text("compare these"), image("pasted-new")] },
    toolUse("t1"),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [text("old screenshot"), image("old")] }] },
    toolUse("t2"),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [text("new screenshot"), image("new")] }] },
  ]);

  const rewritten = rewrite(
    [
      // A removed image in the user's own message leaves nothing behind.
      { role: "user", content: [text(memory), text("compare these"), image("pasted-new")] },
      toolUse("t1"),
      // Inside a tool result, a note takes the removed image's place.
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [text("old screenshot"), text(removed)] }] },
      toolUse("t2"),
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [text("new screenshot"), image("new")] }] },
    ],
    frames,
  );

  // The removal is Claude Code's call: sending the image back would only hit
  // the same limit, so the request goes out as Claude Code trimmed it.
  assert.deepEqual(rewritten[0]?.content, [text("compare these"), image("pasted-new")]);
  assert.deepEqual(rewritten[2]?.content, [
    { type: "tool_result", tool_use_id: "t1", content: [text("old screenshot"), text(removed)] },
  ]);
  // Images that still fit are untouched.
  assert.deepEqual(rewritten[4]?.content, [
    { type: "tool_result", tool_use_id: "t2", content: [text("new screenshot"), image("new")] },
  ]);
});

test("keeps user-authored reminder-like text and ordinary output unchanged", () => {
  const canonical = [
    { role: "user", content: [text("<system-reminder>mine</system-reminder>"), text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: `file says\n${account}`, is_error: false },
        text("<system-reminder>also mine</system-reminder>"),
      ],
    },
  ];
  const wire = structuredClone(canonical);
  (wire[2]!.content as Block[])[0]!.content = `file says\n${account}\n${memory}`;
  assert.deepEqual(rewrite(wire, framesFor(canonical)), canonical);
  assert.deepEqual(rewrite(structuredClone(canonical), framesFor(canonical)), canonical);
});

test("moves a breakpoint on a dropped reminder to the canonical tail", () => {
  const marker = { type: "ephemeral" };
  const rewritten = rewrite(
    [{ role: "user", content: [text("inspect"), { ...text(memory), cache_control: marker }] }],
    framesFor([{ role: "user", content: [text("inspect")] }]),
  );
  assert.deepEqual(rewritten[0]?.content, [{ ...text("inspect"), cache_control: marker }]);
});

test("refuses requests that do not line up with Pi's history", () => {
  const frames = framesFor([
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
  ]);
  assert.throws(() => rewrite([{ role: "user", content: [text("inspect")] }], frames), /1 user messages where Pi's history has 2/);
  assert.throws(
    () =>
      rewrite(
        [
          { role: "user", content: [text("inspect")] },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "other", content: "result" }] },
        ],
        frames,
      ),
    /lost a tool_result block in user message 1/,
  );
});

test("accepts a request from which Claude Code dropped blank user text", () => {
  // An extension notification, then the empty user message that woke the agent.
  const frames = prepareFrames([
    { role: "user", content: [{ type: "text", text: "process exited" }], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "" }], timestamp: 1 },
  ]);
  const wire = [{ role: "user", content: [text("process exited")] }];
  assert.deepEqual(rewrite(wire, frames), wire);
});

test("injects native system history at assistant boundaries", () => {
  const body = {
    system: [
      { type: "text", text: "identity", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "prompt", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "system", content: [{ type: "text", text: "environment" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
      { role: "system", content: [{ type: "text", text: "token reminder" }] },
    ],
  };
  const rewritten = JSON.parse(
    rewriteInitialRequest(Buffer.from(JSON.stringify(body)), framesFor(body.messages), undefined, [
      {
        beforeAssistant: 0,
        content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "mcp__pi__beta" } }],
      },
      {
        beforeAssistant: null,
        content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "mcp__pi__alpha" } }],
      },
    ]).toString("utf8"),
  ) as typeof body;

  assert.deepEqual(rewritten.messages.map((message) => message.role), [
    "user",
    "system",
    "system",
    "assistant",
    "user",
    "system",
    "system",
  ]);
  assert.equal(
    ((rewritten.messages[2]?.content as Array<Record<string, unknown>>)[0] as Record<string, unknown>).type,
    "tool_addition",
  );
  assert.equal(
    ((rewritten.messages.at(-1)?.content as Array<Record<string, unknown>>)[0] as Record<string, unknown>).type,
    "tool_removal",
  );
  assert.equal((rewritten.system[0] as Record<string, unknown>).cache_control, undefined);
  assert.deepEqual((rewritten.system[1] as Record<string, unknown>).cache_control, {
    type: "ephemeral",
    ttl: "1h",
  });
  assert.deepEqual(
    (rewritten.messages[4]?.content as Array<Record<string, unknown>>).at(-1)?.cache_control,
    { type: "ephemeral", ttl: "1h" },
  );
  assert.equal(
    (rewritten.messages.at(-1)?.content as Array<Record<string, unknown>>).at(-1)?.cache_control,
    undefined,
  );
});

test("keeps one breakpoint in a pre-marked multi-block final message (issue #10)", () => {
  // Shape Claude Code sends for Fable after a tool result: a trailing system
  // message whose first block is already marked.
  const marker = { type: "ephemeral", ttl: "1h" };
  const body = {
    system: [
      { type: "text", text: "billing" },
      { type: "text", text: "identity", cache_control: marker },
      { type: "text", text: "prompt", cache_control: marker },
    ],
    tools: [{ name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: marker }],
    messages: [
      { role: "user", content: [{ type: "text", text: "run it" }] },
      { role: "system", content: "environment" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }] },
      {
        role: "system",
        content: [
          { type: "text", text: "date reminder", cache_control: marker },
          { type: "text", text: "parallel tool nudge" },
        ],
      },
    ],
  };
  const rewritten = JSON.parse(
    rewriteInitialRequest(
      Buffer.from(JSON.stringify(body)),
      framesFor(body.messages),
      [{ role: "system", content: [{ type: "text", text: "environment", cache_control: marker }] }],
      [],
    ).toString("utf8"),
  );
  assert.ok(count(rewritten) <= 4, `found ${count(rewritten)} cache_control markers`);
  const trailing = rewritten.messages.at(-1).content as Array<Record<string, unknown>>;
  assert.deepEqual(
    trailing.map((block) => block.cache_control),
    [undefined, undefined],
  );
  assert.deepEqual((rewritten.messages[3].content as Array<Record<string, unknown>>).at(-1)?.cache_control, marker);
});

type WirePayload = { tools?: Block[]; system?: Block[]; messages: WireMessage[] };

function rewritePayload(
  body: WirePayload,
  frames: NativeFrame[],
  initialSystemMessages?: unknown[],
  injections?: Parameters<typeof rewriteInitialRequest>[3],
  cacheReadPrefix?: boolean,
): WirePayload {
  const output = rewriteInitialRequest(
    Buffer.from(JSON.stringify(body)), frames, initialSystemMessages, injections, false, cacheReadPrefix,
  );
  return JSON.parse(output.toString("utf8")) as WirePayload;
}

test("keeps four breakpoints when a system update trails the last user message", () => {
  // A Pi system-prompt update recorded just before the newest user message
  // becomes a trailing system message after Claude Code's marked last user.
  const marker = { type: "ephemeral", ttl: "1h" };
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "one" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "mcp__pi__read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "two" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "mcp__pi__read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "three" }] },
    { role: "assistant", content: [text("done")] },
    { role: "user", content: [text("follow up")] },
  ];
  const wire = structuredClone(canonical) as WireMessage[];
  wire.splice(1, 0, { role: "system", content: [text("environment")] });
  wire.at(-1)!.content = [text(account), { ...text("follow up"), cache_control: marker }];
  const rewritten = rewritePayload(
    {
      tools: [{ name: "mcp__pi__read", input_schema: { type: "object" }, cache_control: marker }],
      system: [
        { type: "text", text: "identity", cache_control: marker },
        { type: "text", text: "prompt", cache_control: marker },
      ],
      messages: wire,
    },
    framesFor(canonical),
    [{ role: "system", content: [{ type: "text", text: "environment", cache_control: marker }] }],
    [{ beforeAssistant: null, content: [text("system prompt section updated")] }],
  );

  assert.ok(count(rewritten) <= 4, `found ${count(rewritten)} cache_control markers`);
  // The final breakpoint sits on the newest non-system message: a trailing system
  // message can move on the next turn, and a marker on it would cache an unreadable prefix.
  assert.equal(rewritten.messages.at(-1)?.role, "system");
  assert.equal(count(rewritten.messages.at(-1)), 0);
  const users = rewritten.messages.filter((message) => message.role === "user");
  assert.deepEqual((users.at(-1)?.content as Block[]).at(-1)?.cache_control, marker);
  assert.deepEqual(
    withoutMarkers(rewritten.messages.filter((message) => message.role !== "system")),
    canonical,
  );
});

test("never emits more than four breakpoints across replay shapes", () => {
  const marker = { type: "ephemeral", ttl: "1h" };
  let checked = 0;
  for (const userCount of [1, 2, 3, 5]) {
    for (const nativeMarker of ["none", "last user", "trailing system", "both"]) {
      for (const trailingInjection of [false, true]) {
        for (const assistantInjection of [false, true]) {
          for (const withInitial of [false, true]) {
            for (const withInjections of [false, true]) {
              for (const toolMarker of [false, true]) {
                for (const systemMarkers of [1, 2]) {
                  // Not constructible: no assistant to inject before, or
                  // injections without an injections argument.
                  if (assistantInjection && userCount < 2) continue;
                  if (!withInjections && (trailingInjection || assistantInjection)) continue;

                  const canonical: WireMessage[] = [{ role: "user", content: [text("inspect")] }];
                  for (let turn = 1; turn < userCount; turn++) {
                    const id = `t${turn}`;
                    canonical.push(
                      { role: "assistant", content: [{ type: "tool_use", id, name: "mcp__pi__read", input: {} }] },
                      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `result ${turn}` }] },
                    );
                  }
                  const wire = structuredClone(canonical);
                  wire.splice(1, 0, { role: "system", content: [text("environment")] });
                  if (nativeMarker === "last user" || nativeMarker === "both") {
                    const last = wire.findLast((message) => message.role === "user")!.content as Block[];
                    last[last.length - 1] = { ...last.at(-1)!, cache_control: marker };
                  }
                  if (nativeMarker === "trailing system" || nativeMarker === "both") {
                    wire.push({ role: "system", content: [{ ...text("token reminder"), cache_control: marker }] });
                  }
                  const injections = withInjections
                    ? [
                        ...(assistantInjection ? [{ beforeAssistant: 0, content: [text("tools changed")] }] : []),
                        ...(trailingInjection ? [{ beforeAssistant: null, content: [text("prompt updated")] }] : []),
                      ]
                    : undefined;
                  const system = [
                    { type: "text", text: "identity", ...(systemMarkers === 2 ? { cache_control: marker } : {}) },
                    { type: "text", text: "prompt", cache_control: marker },
                  ];
                  const shape = JSON.stringify({
                    userCount,
                    nativeMarker,
                    trailingInjection,
                    assistantInjection,
                    withInitial,
                    withInjections,
                    toolMarker,
                    systemMarkers,
                  });

                  const rewritten = rewritePayload(
                    {
                      tools: [
                        { name: "mcp__pi__read", input_schema: { type: "object" }, ...(toolMarker ? { cache_control: marker } : {}) },
                      ],
                      system,
                      messages: wire,
                    },
                    framesFor(canonical),
                    withInitial ? [{ role: "system", content: [{ ...text("environment"), cache_control: marker }] }] : undefined,
                    injections,
                  );
                  assert.ok(count(rewritten) <= 4, `${shape}: found ${count(rewritten)} cache_control markers`);
                  if (withInitial || withInjections) {
                    const newest = rewritten.messages.findLast((message) => message.role !== "system");
                    assert.deepEqual((newest?.content as Block[]).at(-1)?.cache_control, marker, shape);
                  }
                  assert.deepEqual(
                    withoutMarkers(rewritten.messages.filter((message) => message.role !== "system")),
                    canonical,
                    shape,
                  );

                  const prefixed = rewritePayload(
                    {
                      tools: [
                        { name: "mcp__pi__read", input_schema: { type: "object" }, ...(toolMarker ? { cache_control: marker } : {}) },
                      ],
                      system,
                      messages: structuredClone(wire),
                    },
                    framesFor(canonical),
                    withInitial ? [{ role: "system", content: [{ ...text("environment"), cache_control: marker }] }] : undefined,
                    injections,
                    true,
                  );
                  assert.ok(count(prefixed) <= 4, `${shape} prefix: found ${count(prefixed)} cache_control markers`);
                  const question = prefixed.messages.findLastIndex((message) => message.role === "user");
                  assert.equal(count((prefixed.messages[question]!.content as Block[]).at(-1)), 0, shape);
                  assert.equal(count(prefixed.messages.slice(question + 1)), 0, shape);
                  if (userCount > 1) {
                    assert.deepEqual((prefixed.messages[question - 1]!.content as Block[]).at(-1)?.cache_control, marker, shape);
                  }
                  checked += 1;
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 576, "every constructible shape is checked");
});

test("keeps four breakpoints when a system update follows Claude Code's marked user message", () => {
  // Seen live 2026-11-07: Pi's mid-session "Updated system prompt section" arrives as a
  // trailing system message after the newest user message, which Claude Code had
  // already marked. That marker plus the final and previous-query markers made five
  // ("A maximum of 4 blocks with cache_control may be provided. Found 5.").
  const marker = { type: "ephemeral", ttl: "1h" };
  const body = {
    system: [
      { type: "text", text: "billing" },
      { type: "text", text: "identity", cache_control: marker },
      { type: "text", text: "prompt", cache_control: marker },
    ],
    tools: [{ name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: marker }],
    messages: [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "system", content: [{ type: "text", text: "environment" }] },
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
      { role: "assistant", content: [{ type: "text", text: "a2" }] },
      { role: "user", content: [{ type: "text", text: "three", cache_control: marker }] },
      { role: "system", content: [{ type: "text", text: "Updated system prompt section" }] },
    ],
  };
  const rewritten = JSON.parse(
    rewriteInitialRequest(
      Buffer.from(JSON.stringify(body)),
      framesFor(body.messages),
      [{ role: "system", content: [{ type: "text", text: "environment", cache_control: marker }] }],
      [{ beforeAssistant: null, content: [{ type: "text", text: "Updated system prompt section" }] }],
    ).toString("utf8"),
  );
  const count = (value: unknown): number =>
    Array.isArray(value)
      ? value.reduce((sum: number, child) => sum + count(child), 0)
      : value && typeof value === "object"
        ? Object.entries(value).reduce(
            (sum: number, [key, child]) => sum + (key === "cache_control" ? 1 : count(child)),
            0,
          )
        : 0;
  assert.equal(count(rewritten), 4);
  // The previous query ("two") and the final message keep the conversation markers.
  const messages = rewritten.messages as Array<{ role: string; content: unknown }>;
  const marked = messages.flatMap((message, index) => (count(message.content) ? [index] : []));
  // #35: the final breakpoint sits on the newest non-system message ("three").
  assert.deepEqual(marked, [messages.findIndex((message) => contentHas(message, "two")), messages.findIndex((message) => contentHas(message, "three"))]);
});

function contentHas(message: { content: unknown }, text: string): boolean {
  return Array.isArray(message.content) && message.content.some((block) => (block as Block).text === text);
}

const userFrame = (text: string) => ({
  type: "user" as const,
  message: { role: "user" as const, content: [{ type: "text", text }] },
});

for (const key of [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]) {
  test(`rejects ${key} for model discovery and requests`, async () => {
    const env = { [key]: "1", ANTHROPIC_API_KEY: "pi-test-dummy" };
    const error = new RegExp(`refuses conflicting auth/backend overrides:.*${key}`);
    await assert.rejects(discoverClaudeModels(env), error);
    await assert.rejects(
      runClaudeRequest({
        model: "sonnet",
        frames: [],
        systemPrompt: "",
        manifest: [],
        extraBody: {},
        env,
      }),
      error,
    );
  });
}

test("runs a request through a stream-json Claude executable with an inherited API key", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-test-"));
  const workingRoot = await realpath(root);
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import readline from "node:readline";
import {appendFileSync, readFileSync} from "node:fs";
if ("ANTHROPIC_API_KEY" in process.env) throw new Error("API key leaked to Claude child");
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
if (process.argv.includes("--system-prompt-file")) {
  for (const name of ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING"]) {
    if (process.env[name] !== "1") throw new Error(\`worker privacy flag missing: \${name}\`);
  }
}
if (process.cwd() !== process.env.EXPECTED_CWD) throw new Error(\`wrong cwd: \${process.cwd()}\`);
if (process.env.CLAUDE_CODE_ENTRYPOINT !== "pi-agent") throw new Error(\`wrong entrypoint: \${process.env.CLAUDE_CODE_ENTRYPOINT}\`);
if (process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS !== "1") throw new Error("file mentions enabled");
if (process.env.PROCESS_LOG) appendFileSync(process.env.PROCESS_LOG, \`\${process.pid}\\n\`);
const systemIndex = process.argv.indexOf("--system-prompt-file");
if (systemIndex >= 0 && readFileSync(process.argv[systemIndex + 1], "utf8") !== process.env.EXPECTED_SYSTEM_PROMPT) {
  throw new Error("wrong system prompt");
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
let queryCount = 0;
// Real Claude Code echoes a frame's uuid on that frame's result.
const echoUuid = frame => frame.uuid ? {user_message_uuids: [frame.uuid]} : {};
const strayResult = {type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0};
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: {
          models: [
            {value: "default", resolvedModel: "claude-opus-5-5[1m]", displayName: "Default", description: "Opus with 1M context"},
            {value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Efficient", supportsAdaptiveThinking: true}
          ]
        }
      }
    }));
    continue;
  }
  if (frame.shouldQuery === false) {
    console.log(JSON.stringify({type: "result", num_turns: 0, ...echoUuid(frame)}));
    continue;
  }
  if (frame.type !== "user") continue;
  queryCount += 1;
  const requestedTool = frame.message?.content?.some?.(block => block.type === "text" && block.text === "call-tool");
  const text = queryCount === 1 ? "ok" : \`ok\${queryCount}\`;
  const id = queryCount === 1 ? "m_fake" : \`m_fake_\${queryCount}\`;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  if (requestedTool) {
    const content = [{type: "tool_use", id: "tool_fake", name: "mcp__pi__echo", input: {value: "test"}}];
    console.log(JSON.stringify({type: "stream_event", event: {type: "message_stop"}}));
    console.log(JSON.stringify({type: "assistant", message: {id, role: "assistant", content, stop_reason: "tool_use", usage}}));
    console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage, ...echoUuid(frame)}));
    continue;
  }
  if (process.env.NATIVE_ERROR) {
    const content = [{type: "text", text: "Usage limit"}];
    console.log(JSON.stringify({type: "assistant", error: "rate_limit", message: {id, role: "assistant", content, usage}}));
    console.log(JSON.stringify({type: "result", subtype: "success", is_error: true, usage, ...echoUuid(frame)}));
    continue;
  }
  const events = [
    {type: "message_start", message: {id, role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id, role: "assistant", content: [{type: "text", text}], stop_reason: "end_turn", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage, ...echoUuid(frame)}));
  // A result no turn waits for stays buffered until the next turn reads it.
  if (process.env.STALE_RESULT === "foreign") console.log(JSON.stringify({...strayResult, user_message_uuids: ["other"]}));
  if (process.env.STALE_RESULT === "bare") console.log(JSON.stringify(strayResult));
}
`,
    "utf8",
  );
  // Windows cannot execute a shebang script directly; go through a .cmd shim,
  // which also exercises the extension's cmd.exe launch path.
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) {
    await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  }
  await chmod(executable, 0o755);

  const events: string[] = [];
  const originalApiKey = process.env.ANTHROPIC_API_KEY;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.ANTHROPIC_API_KEY = "pi-test-dummy";
    // Keep the saved login status out of the real agent directory.
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    const provider = createClaudeCodeProvider();
    const authCheck = await provider.auth.apiKey?.check?.({
      ctx: {
        env: async (name) => (name === "PI_CLAUDE_CODE_COMMAND" ? executable : undefined),
        fileExists: async () => false,
      },
      signal: new AbortController().signal,
    });
    assert.equal(authCheck?.type, "oauth");
    assert.equal(provider.auth.oauth?.isSubscription, true);
    await assert.rejects(
      provider.auth.oauth!.login({
        signal: new AbortController().signal,
        prompt: async () => "",
        notify: () => {},
      }),
      /claude auth login/,
    );

    const explicitEnv = Object.freeze({
      PATH: process.env.PATH,
      PI_CLAUDE_CODE_COMMAND: executable,
      EXPECTED_CWD: process.cwd(),
      ANTHROPIC_API_KEY: "pi-test-explicit-dummy",
    });
    assert.equal((await getClaudeStatus(explicitEnv)).subscription, true);
    for (const env of [
      { PI_CLAUDE_CODE_COMMAND: executable, EXPECTED_CWD: process.cwd() },
      explicitEnv,
    ]) {
      const discovered = await discoverClaudeModels(env, undefined, 5_000);
      assert.deepEqual(discovered.map((model) => model.value), ["default", "sonnet"]);
    }

    const result = await runClaudeRequest({
      model: "sonnet",
      cwd: workingRoot,
      frames: [
        { type: "user", message: { role: "user", content: [{ type: "text", text: "old" }] }, shouldQuery: false },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "old reply" }] } },
        { type: "user", message: { role: "user", content: [{ type: "text", text: "new" }] } },
      ],
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: {
        PI_CLAUDE_CODE_COMMAND: executable,
        EXPECTED_CWD: workingRoot,
        EXPECTED_SYSTEM_PROMPT: "system",
      },
      timeoutMs: 5_000,
      onEvent: (event) => events.push(event.type),
    });
    assert.equal(result.message.id, "m_fake");
    assert.equal(result.message.stop_reason, "end_turn");
    assert.equal(result.usage.input_tokens, 3);
    assert.equal(result.relay.upstreamRequests, 0);
    assert.equal(events.at(-1), "message_stop");

    const processLog = join(root, "processes.log");
    const common = {
      model: "sonnet",
      cwd: workingRoot,
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: {
        PI_CLAUDE_CODE_COMMAND: executable,
        EXPECTED_CWD: workingRoot,
        EXPECTED_SYSTEM_PROMPT: "system",
        PROCESS_LOG: processLog,
        ANTHROPIC_API_KEY: explicitEnv.ANTHROPIC_API_KEY,
      },
      timeoutMs: 5_000,
    };
    const first = await runClaudeRequest({
      ...common,
      sessionId: "stable-session",
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "one" }] } }],
    });
    const second = await runClaudeRequest({
      ...common,
      sessionId: "stable-session",
      frames: [
        {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "one" }] },
          shouldQuery: false,
        },
        // prepareFrames tags replayed turns with their model; that must not break continuation.
        { type: "assistant", message: { role: "assistant", content: first.message.content, model: "opus" } },
        { type: "user", message: { role: "user", content: [{ type: "text", text: "two" }] } },
      ],
    });
    assert.equal(second.message.id, "m_fake_2");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 1);
    assert.equal(cachedClaudeProcessCount(), 1);

    // A branch mismatch replaces the warm process instead of risking stale
    // hidden Claude state.
    const branched = await runClaudeRequest({
      ...common,
      sessionId: "stable-session",
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "branch" }] } }],
    });
    assert.equal(branched.message.id, "m_fake");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 2);

    // Each conversation keeps its own warm process: a third conversation does
    // not push out the others.
    for (const sessionId of ["second-session", "third-session"]) {
      await runClaudeRequest({
        ...common,
        sessionId,
        frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: sessionId }] } }],
      });
    }
    assert.equal(cachedClaudeProcessCount(), 3);
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 4);

    // A side request about a conversation runs on a one-shot process and
    // leaves the conversation's warm process in place.
    await runClaudeRequest({
      ...common,
      sessionId: "second-session",
      cacheReadPrefix: true,
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "side question" }] } }],
    });
    assert.equal(cachedClaudeProcessCount(), 3);
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 5);

    // A tool call keeps the warm process: Claude Code's hidden history holds
    // its own denial, but the relay sends Pi's real tool result upstream, so
    // the next request only writes the new tool-result frame.
    const toolCommon = {
      ...common,
      manifest: [
        {
          name: "echo",
          description: "Echo a value",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
      extraBody: {
        tools: [
          {
            name: "mcp__pi__echo",
            description: "Echo a value",
            input_schema: { type: "object", properties: { value: { type: "string" } } },
          },
        ],
      },
    };
    const toolCall = await runClaudeRequest({
      ...toolCommon,
      sessionId: "tool-session",
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "call-tool" }] } }],
    });
    assert.equal(toolCall.message.stop_reason, "tool_use");
    assert.equal(cachedClaudeProcessCount(), 4);
    const afterTool = await runClaudeRequest({
      ...toolCommon,
      sessionId: "tool-session",
      frames: [
        {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "call-tool" }] },
          shouldQuery: false,
        },
        { type: "assistant", message: { role: "assistant", content: toolCall.message.content } },
        {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool_fake", content: "echoed" }],
          },
        },
      ],
    });
    assert.equal(afterTool.message.id, "m_fake_2");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 6);
    assert.equal(explicitEnv.ANTHROPIC_API_KEY === "pi-test-explicit-dummy", true);
    assert.equal(common.env.ANTHROPIC_API_KEY === "pi-test-explicit-dummy", true);
    assert.equal(process.env.ANTHROPIC_API_KEY === "pi-test-dummy", true);

    // A late result for another user message must not end the next warm turn.
    const warmTurns = async (sessionId: string, extra: Record<string, string>) => {
      const warm = { ...common, env: { ...common.env, ...extra }, sessionId };
      const one = await runClaudeRequest({ ...warm, frames: [userFrame("one")] });
      return runClaudeRequest({
        ...warm,
        frames: [
          { ...userFrame("one"), shouldQuery: false },
          { type: "assistant", message: { role: "assistant", content: one.message.content } },
          userFrame("two"),
        ],
      });
    };
    const foreign = await warmTurns("foreign-session", { STALE_RESULT: "foreign" });
    assert.equal(foreign.message.id, "m_fake_2");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 7);

    // A stray result without a uuid fails the warm turn before any output, so
    // it is replayed once on a fresh process.
    const bare = await warmTurns("bare-session", { STALE_RESULT: "bare" });
    assert.equal(bare.message.id, "m_fake");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 9);

    // A native error assistant reports its text, not an incomplete response.
    await assert.rejects(
      runClaudeRequest({ ...common, env: { ...common.env, NATIVE_ERROR: "1" }, frames: [userFrame("one")] }),
      /Claude Code API error: Usage limit/,
    );
  } finally {
    if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalApiKey;
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Run one turn through a fake Claude Code that, like the real one, reads the
 * relayed response and retries once natively. `upstream` answers the relayed
 * request; without it the relay points at a closed port.
 */
async function failingUpstreamTurn(
  upstream?: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<{ message: string; retryable: boolean }> {
  let server: http.Server | undefined;
  let port: number;
  if (upstream) {
    server = http.createServer(upstream);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    port = address.port;
  } else {
    // Reserve a port, then close it so connecting is refused.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-upstream-")));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(\`\${process.env.ANTHROPIC_BASE_URL}/v1/messages\`, {
        method: "POST",
        body: JSON.stringify({messages: [frame.message]}),
      });
      await response.text();
    } catch {}
  }
  console.log(JSON.stringify({type: "result", subtype: "error_during_execution", is_error: true}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const error = await runClaudeRequest({
      model: "sonnet",
      cwd: root,
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: { PI_CLAUDE_CODE_COMMAND: executable },
      upstreamUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 5_000,
    }).then(
      () => assert.fail("expected the upstream failure to fail the turn"),
      (error: Error) => error,
    );
    const failed = { role: "assistant", stopReason: "error", errorMessage: error.message } as AssistantMessage;
    return { message: error.message, retryable: isRetryableAssistantError(failed) };
  } finally {
    closeClaudeProcesses();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

test("reports a dropped upstream stream as a retryable error", async () => {
  // Anthropic answers 200, starts streaming, then the connection drops.
  const { message, retryable } = await failingUpstreamTurn(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const usage = { input_tokens: 2, output_tokens: 0 };
    response.write(
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } })}\n\n`,
    );
    setTimeout(() => response.socket?.destroy(), 20);
  });
  assert.match(message, /status 200, capture incomplete/);
  assert.match(message, /native retries denied 1/);
  assert.equal(retryable, true);
});

test("reports an upstream connection lost before a response as a retryable error", async () => {
  // The connection drops before Anthropic sends a status.
  const hangUp = await failingUpstreamTurn(async (request) => {
    for await (const _chunk of request);
    request.socket.destroy();
  });
  assert.match(hangUp.message, /connection lost before a response \(status unknown/);
  assert.match(hangUp.message, /relay failure Error: socket hang up/);
  assert.equal(hangUp.retryable, true);

  // The connection is refused outright; the reason lives in the error code.
  const refused = await failingUpstreamTurn();
  assert.match(refused.message, /connection lost before a response \(status unknown/);
  assert.match(refused.message, /ECONNREFUSED/);
  assert.equal(refused.retryable, true);
});

test("reports upstream 5xx as retryable and keeps 4xx non-retryable", async () => {
  // 529 (overloaded) is not in Pi's status list and may come without a body.
  const overloaded = await failingUpstreamTurn(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(529).end();
  });
  assert.match(overloaded.message, /upstream server error \(status 529/);
  assert.equal(overloaded.retryable, true);

  const invalid = await failingUpstreamTurn(async (request, response) => {
    for await (const _chunk of request);
    response
      .writeHead(400, { "content-type": "application/json" })
      .end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }));
  });
  assert.match(invalid.message, /Incomplete Claude Code upstream response \(status 400.*upstream said: bad request/);
  assert.equal(invalid.retryable, false);
});

/**
 * A fake Claude Code that behaves like the real one around tools: it lists
 * tools from the configured HTTP MCP server, keeps its own hidden history,
 * records its in-process denial as each tool result, and sends that history
 * through the relay on every query.
 */
const HIDDEN_HISTORY_CLAUDE = `#!/usr/bin/env node
import readline from "node:readline";
import {appendFileSync} from "node:fs";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
appendFileSync(process.env.PROCESS_LOG, \`\${process.pid}\\n\`);
const config = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]);
const server = config.mcpServers.pi;
if (server.type !== "http" || server.command) throw new Error("expected an HTTP MCP server");
const rpc = async (body) => (await fetch(server.url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)})).json();
await rpc({jsonrpc: "2.0", id: 0, method: "initialize", params: {protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {name: "fake", version: "1"}}});
const tools = (await rpc({jsonrpc: "2.0", id: 1, method: "tools/list"})).result.tools.map((tool) => "mcp__pi__" + tool.name);
appendFileSync(process.env.PROCESS_LOG.replace(/\\.log$/, ".tools"), tools.join(",") + "\\n");
const history = [];
let turns = 0;
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type !== "user" && frame.type !== "assistant") continue;
  let content = frame.message.content;
  // Simulate hidden history that no longer lines up with Pi's: an extra user message.
  if (process.env.EXTRA_USER_MESSAGE && turns > 0) history.push({role: "user", content: [{type: "text", text: "stray"}]}, {role: "assistant", content: [{type: "text", text: "stray"}]});
  const previous = history.at(-1);
  if (frame.type === "user" && previous?.role === "user") {
    // Like Claude Code: a frame after its own denial joins that user message,
    // and results for tool calls it already answered are dropped.
    const answered = new Set(previous.content.filter((block) => block.type === "tool_result").map((block) => block.tool_use_id));
    previous.content.push(...content.filter((block) => block.type !== "tool_result" || !answered.has(block.tool_use_id)));
  } else {
    history.push({role: frame.message.role, content});
  }
  if (frame.shouldQuery === false || frame.type === "assistant") {
    if (frame.type === "user") console.log(JSON.stringify({type: "result", num_turns: 0, user_message_uuids: [frame.uuid]}));
    continue;
  }
  turns += 1;
  const response = await fetch(\`\${process.env.ANTHROPIC_BASE_URL}/v1/messages\`, {method: "POST", body: JSON.stringify({messages: history})});
  const sse = await response.text();
  const events = sse.split("\\n\\n").filter((chunk) => chunk.startsWith("data:")).map((chunk) => JSON.parse(chunk.slice(5)));
  const start = events.find((event) => event.type === "message_start");
  const blocks = events.filter((event) => event.type === "content_block_start").map((event) => event.content_block);
  const message = {...start.message, content: blocks, stop_reason: blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn"};
  console.log(JSON.stringify({type: "assistant", message}));
  history.push({role: "assistant", content: blocks});
  const uses = blocks.filter((block) => block.type === "tool_use");
  if (uses.length) {
    // dontAsk mode denies the MCP call in-process; the denial becomes hidden history.
    history.push({role: "user", content: uses.map((use) => ({type: "tool_result", tool_use_id: use.id, content: "Permission to use " + use.name + " has been denied", is_error: true}))});
    console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, num_turns: 2, usage: start.message.usage, user_message_uuids: [frame.uuid]}));
  } else {
    console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, num_turns: 1, usage: start.message.usage, user_message_uuids: [frame.uuid]}));
  }
}
`;

test("reuses one warm Claude process across tool calls and sends Pi's tool results upstream", async () => {
  const upstreamBodies: Array<{ messages: WireMessage[] }> = [];
  const upstream = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body) as { messages: WireMessage[] };
    upstreamBodies.push(parsed);
    const turn = parsed.messages.filter((message) => message.role === "assistant").length;
    const usage = { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const block =
      turn < 2
        ? { type: "tool_use", id: `tool_${turn}`, name: "mcp__pi__echo", input: {} }
        : { type: "text", text: "done" };
    const events = [
      { type: "message_start", message: { id: `m_${turn}`, role: "assistant", content: [], usage } },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: turn < 2 ? "tool_use" : "end_turn" }, usage },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-tools-")));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(executable, HIDDEN_HISTORY_CLAUDE, "utf8");
  await chmod(executable, 0o755);
  const processLog = join(root, "processes.log");

  const manifest = [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }];
  const conversation = async (sessionId: string, env: Record<string, string> = {}) => {
    const frames: NativeFrame[] = [userFrame("start")];
    for (;;) {
      const output = await runClaudeRequest({
        model: "sonnet",
        cwd: root,
        frames: structuredClone(frames),
        systemPrompt: "system",
        manifest,
        extraBody: { tools: [] },
        env: { PI_CLAUDE_CODE_COMMAND: executable, PROCESS_LOG: processLog, ...env },
        upstreamUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5_000,
        sessionId,
      });
      const uses = output.message.content.filter((block) => block.type === "tool_use");
      if (!uses.length) return output;
      for (const frame of frames) if (frame.type === "user") frame.shouldQuery = false;
      frames.push({ type: "assistant", message: { role: "assistant", content: output.message.content } });
      frames.push({
        type: "user",
        message: {
          role: "user",
          content: uses.map((use) => ({ type: "tool_result", tool_use_id: use.id, content: `pi result ${use.id}` })),
        },
      });
    }
  };
  const processes = async () => (await readFile(processLog, "utf8")).trim().split("\n").length;

  try {
    const final = await conversation("tool-loop");
    assert.equal((final.message.content[0] as { text: string }).text, "done");
    // Three requests, two of them after a tool call, all on one Claude Code process.
    assert.equal(upstreamBodies.length, 3);
    assert.equal(await processes(), 1);
    assert.equal(cachedClaudeProcessCount(), 1);
    // The process listed Pi's tools from the relay's MCP endpoint.
    assert.equal((await readFile(join(root, "processes.tools"), "utf8")).trim(), "mcp__pi__echo");
    // Upstream saw Pi's real tool results, never Claude Code's hidden denials.
    const toolResults = upstreamBodies[2]!.messages.flatMap((message) =>
      Array.isArray(message.content) ? (message.content as Block[]).filter((block) => block.type === "tool_result") : [],
    );
    assert.deepEqual(
      toolResults.map((block) => block.content),
      ["pi result tool_0", "pi result tool_1"],
    );
    assert.doesNotMatch(JSON.stringify(upstreamBodies), /has been denied/);

    // The warm process closes after five idle minutes, not five minutes after
    // it started: a conversation that keeps going for longer, with short gaps,
    // stays on one process.
    await closeClaudeProcesses();
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const startedWith = await processes();
      const frames: NativeFrame[] = [userFrame("start")];
      for (let turn = 0; turn < 3; turn++) {
        const output = await runClaudeRequest({
          model: "sonnet",
          cwd: root,
          frames: structuredClone(frames),
          systemPrompt: "system",
          manifest,
          extraBody: { tools: [] },
          env: { PI_CLAUDE_CODE_COMMAND: executable, PROCESS_LOG: processLog },
          upstreamUrl: `http://127.0.0.1:${port}`,
          timeoutMs: 5_000,
          sessionId: "long-running",
        });
        const uses = output.message.content.filter((block) => block.type === "tool_use");
        if (!uses.length) break;
        for (const frame of frames) if (frame.type === "user") frame.shouldQuery = false;
        frames.push({ type: "assistant", message: { role: "assistant", content: output.message.content } });
        frames.push({
          type: "user",
          message: { role: "user", content: uses.map((use) => ({ type: "tool_result", tool_use_id: use.id, content: "ok" })) },
        });
        clock += 3 * 60 * 1_000; // 3 minutes between requests: 6 minutes in all
      }
      assert.equal((await processes()) - startedWith, 1);
    } finally {
      Date.now = realNow;
    }

    // When the warm process's history no longer lines up with Pi's, the relay
    // refuses the rewrite before forwarding and the turn replays on a fresh process.
    await closeClaudeProcesses();
    upstreamBodies.length = 0;
    const before = await processes();
    const replayed = await conversation("diverged", { EXTRA_USER_MESSAGE: "1" });
    assert.equal((replayed.message.content[0] as { text: string }).text, "done");
    assert.equal(upstreamBodies.length, 3);
    assert.doesNotMatch(JSON.stringify(upstreamBodies), /stray/);
    // One process for the first request, then a fresh replay after each refused warm continuation.
    assert.equal((await processes()) - before, 3);
  } finally {
    await closeClaudeProcesses();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps four breakpoints when Pi history follows Claude Code's marked system tail", () => {
  const marker = { type: "ephemeral", ttl: "1h" };
  const canonical = [
    { role: "user", content: [text("q0")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: { cache_control: "no-store" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }] },
  ];
  const body = {
    system: [text("billing"), { ...text("identity"), cache_control: marker }, { ...text("prompt"), cache_control: marker }],
    tools: [{ name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: marker }],
    messages: [
      canonical[0],
      { role: "system", content: [{ ...text("environment"), cache_control: marker }] },
      canonical[1],
      canonical[2],
      { role: "system", content: [{ ...text("date"), cache_control: marker }, text("nudge")] },
    ],
  };
  const out = JSON.parse(
    rewriteInitialRequest(Buffer.from(JSON.stringify(body)), framesFor(canonical), undefined, [
      { beforeAssistant: null, content: [text("Updated system prompt section")] },
    ]).toString("utf8"),
  ) as { messages: Array<{ role: string; content: Block[] }> };
  const markers = JSON.stringify(out).split('"cache_control":{').length - 1;
  assert.ok(markers <= 4, `found ${markers} cache_control markers`);
  assert.ok(out.messages[1]!.content[0]!.cache_control, "environment keeps its marker");
  // #35: the final breakpoint sits on the newest non-system message, not a trailing system message.
  assert.ok(out.messages.findLast((message) => message.role !== "system")!.content.at(-1)!.cache_control, "newest non-system message is marked");
  const call = out.messages.find((message) => message.role === "assistant")!.content[0] as { input: Block };
  assert.deepEqual(call.input, { cache_control: "no-store" }, "a tool argument named cache_control is kept");
});

test("reports a transient upstream stream error as retryable and keeps others non-retryable", async () => {
  // Anthropic answers 200, starts streaming, then sends an error event instead of message_stop.
  const streamError = (type: string, message: string) =>
    failingUpstreamTurn(async (request, response) => {
      for await (const _chunk of request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const usage = { input_tokens: 2, output_tokens: 0 };
      response.write(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } })}\n\n`,
      );
      response.end(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`);
    });

  const apiError = await streamError("api_error", "Unable to complete this request right now. Please try again.");
  assert.match(apiError.message, /upstream server error \(status 200, capture incomplete/);
  assert.match(apiError.message, /upstream said: api_error: Unable to complete this request/);
  assert.equal(apiError.retryable, true);

  const overloaded = await streamError("overloaded_error", "Overloaded");
  assert.match(overloaded.message, /upstream server error \(status 200/);
  assert.equal(overloaded.retryable, true);

  const invalid = await streamError("invalid_request_error", "bad request");
  assert.match(invalid.message, /Incomplete Claude Code upstream response \(status 200.*upstream said: invalid_request_error: bad request/);
  assert.equal(invalid.retryable, false);
});

test("hands Pi the request it is about to send, and the response status", async () => {
  const received: Array<{ messages: WireMessage[]; marked?: boolean }> = [];
  const upstream = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body) as { messages: WireMessage[] });
    const usage = { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const events = [
      { type: "message_start", message: { id: "m_1", role: "assistant", content: [], usage } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_hook" });
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-hook-")));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(executable, HIDDEN_HISTORY_CLAUDE, "utf8");
  await chmod(executable, 0o755);
  const run = (onPayload: (payload: unknown) => unknown, onResponse?: (status: number, headers: Record<string, string>) => void) =>
    runClaudeRequest({
      model: "sonnet",
      cwd: root,
      frames: [userFrame("start")],
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: { PI_CLAUDE_CODE_COMMAND: executable, PROCESS_LOG: join(root, "processes.log") },
      upstreamUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 5_000,
      onPayload,
      onResponse,
    });

  try {
    // The hook sees the request after reminders are stripped: exactly what Anthropic receives.
    const seen: unknown[] = [];
    const responses: Array<[number, string | undefined]> = [];
    await run(
      (payload) => void seen.push(structuredClone(payload)),
      (status, headers) => void responses.push([status, headers["request-id"]]),
    );
    assert.deepEqual(seen, received);
    assert.deepEqual(responses, [[200, "req_hook"]]);

    // A returned payload replaces the request.
    await run((payload) => ({ ...(payload as object), marked: true }));
    assert.equal(received[1]?.marked, true);
  } finally {
    await closeClaudeProcesses();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
