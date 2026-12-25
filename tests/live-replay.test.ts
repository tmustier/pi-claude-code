/**
 * Runs the installed Claude Code against a local stand-in for Anthropic and checks that a restarted
 * process, and a side request, send the request a running process would have sent. The prompt cache
 * depends on that, and only the real program shows it: Claude Code decides what to keep of a replayed
 * history, and it updates itself. No tokens are used, but a logged-in Claude Code is needed.
 *
 *   PI_CLAUDE_CODE_LIVE_TESTS=1 npm test
 *
 * Run it after Claude Code updates. If it fails, a restart or side request is losing cached history.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as http from "node:http";
import test from "node:test";
import { deflateSync, crc32 } from "node:zlib";
import { normalizeContext, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { streamClaudeCode, type ClaudeCodeStreamOptions } from "../src/stream.ts";

type Block = Record<string, any>;
type Request = { system: unknown; tools: unknown; messages: Array<{ role: string; content: unknown }> };

const live = process.env.PI_CLAUDE_CODE_LIVE_TESTS === "1";
const skip = live ? false : "set PI_CLAUDE_CODE_LIVE_TESTS=1 to run against the installed Claude Code";

function png(): string {
  const side = 64;
  const raw = Buffer.alloc((side * 4 + 1) * side, 200);
  for (let row = 0; row < side; row++) raw[row * (side * 4 + 1)] = 0;
  const chunk = (type: string, data: Buffer) => {
    const typed = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const thinking = (text: string): Block => ({
  type: "thinking",
  thinking: text,
  signature: `sig_${createHash("sha1").update(text).digest("hex")}`,
});
const redacted = (): Block => ({ type: "redacted_thinking", data: `REDACTED_${"x".repeat(40)}` });
const text = (value: string): Block => ({ type: "text", text: value });
const toolUse = (id: string, name: string, input: Block): Block => ({ type: "tool_use", id, name: `mcp__pi__${name}`, input });

/** What "Anthropic" answers, one reply per request: thinking, parallel tools, an image, an error. */
const REPLIES: Block[][] = [
  [thinking("Plan: echo first."), text("Calling echo."), toolUse("toolu_01", "echo", { value: "a" })],
  [thinking("Now two at once."), toolUse("toolu_02", "shot", {}), toolUse("toolu_03", "echo", { value: "b" })],
  [redacted(), text("First answer.")],
  [text("Second answer, no thinking.")],
  [thinking("One more tool."), toolUse("toolu_04", "fail", {})],
  [thinking("Wrap up."), text("Done.")],
];
const QUESTIONS = ["First question: please use the tools.", "Second question.", "Third question."];

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  parameters: { type: "object", properties: { value: { type: "string" } } },
});
const SYSTEM = { systemPrompt: `You are a test agent. ${"Stable prompt. ".repeat(50)}`, tools: [tool("echo"), tool("shot"), tool("fail")] };

function toolResult(call: Block): Message {
  const base = { role: "toolResult" as const, toolCallId: call.id, toolName: call.name, timestamp: 1 };
  if (call.name === "shot") {
    return { ...base, content: [{ type: "text", text: "screenshot" }, { type: "image", data: png(), mimeType: "image/png" }], isError: false };
  }
  if (call.name === "fail") return { ...base, content: [{ type: "text", text: "boom" }], isError: true };
  return { ...base, content: [{ type: "text", text: `echoed ${call.arguments.value}` }], isError: false };
}

const withoutMarkers = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (key, child) => (key === "cache_control" ? undefined : child)));

/** A request as an ordered list of labelled parts, so a difference can be named. */
function parts(request: Request): Array<[string, unknown]> {
  return [
    ["system prompt", request.system],
    ["tools", request.tools],
    ...request.messages.flatMap((message, index) =>
      (Array.isArray(message.content) ? message.content : [message.content]).map(
        (block, at): [string, unknown] => [`message ${index + 1} (${message.role}), block ${at + 1}`, block],
      ),
    ),
  ];
}

/** Where `actual` first departs from `expected`, comparing only as far as `expected` goes when asked. */
function firstDifference(expected: Request, actual: Request, prefixOnly = false): string | undefined {
  const left = parts(withoutMarkers(expected));
  const right = parts(withoutMarkers(actual));
  const length = prefixOnly ? left.length : Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const [a, b] = [JSON.stringify(left[index]?.[1]), JSON.stringify(right[index]?.[1])];
    if (a !== b) return `${left[index]?.[0] ?? right[index]?.[0]}: expected ${a?.slice(0, 160)}, got ${b?.slice(0, 160)}`;
  }
  return undefined;
}

const marked = (request: Request) =>
  parts(request)
    .filter(([, block]) => block !== null && typeof block === "object" && JSON.stringify(block).includes('"cache_control":{"type"'))
    .map(([label]) => label);

for (const modelId of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
  test(`${modelId}: a restarted process and a side request send what the running process sent`, { skip, timeout: 300_000 }, async (t) => {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === modelId);
    if (!model) return t.skip(`${modelId} is not in the catalog`);

    const requests: Request[] = [];
    let reply = 0;
    let sideQuestion = false;
    const upstream = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.method !== "POST" || !request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
        response.writeHead(404).end("{}");
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Request & { model: string };
      requests.push(body);
      const content = sideQuestion ? [text("side answer")] : REPLIES[reply++ % REPLIES.length]!;
      const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      response.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_${requests.length}` });
      const send = (event: Block) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      send({
        type: "message_start",
        message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage },
      });
      content.forEach((block, index) => {
        if (block.type === "thinking") {
          send({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
          send({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
          send({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
        } else if (block.type === "redacted_thinking") {
          send({ type: "content_block_start", index, content_block: block });
        } else if (block.type === "text") {
          send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
          send({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
        } else {
          send({ type: "content_block_start", index, content_block: { ...block, input: {} } });
          send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
        }
        send({ type: "content_block_stop", index });
      });
      const stopReason = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
      send({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } });
      send({ type: "message_stop" });
      response.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    t.after(async () => {
      await closeClaudeProcesses();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });

    const hooked: unknown[] = [];
    const ask = async (messages: Message[], sessionId: string, extra: Partial<ClaudeCodeStreamOptions> = {}) => {
      const options = { sessionId, reasoning: "high", timeoutMs: 60_000, upstreamUrl, ...extra } as ClaudeCodeStreamOptions;
      const message = await streamClaudeCode(model, normalizeContext({ ...SYSTEM, messages } as never), options).result();
      assert.notEqual(message.stopReason, "error", message.errorMessage);
      return message;
    };
    const taken = () => requests.splice(0);

    // One conversation on one running process. Each turn's history is kept for the replays below.
    const history: Message[] = [{ role: "user", content: [{ type: "text", text: QUESTIONS[0]! }], timestamp: 1 }];
    const histories: Message[][] = [];
    let asked = 1;
    for (let turn = 0; turn < REPLIES.length; turn++) {
      histories.push(structuredClone(history));
      const message: AssistantMessage = await ask(history, "running", { onPayload: (payload) => void hooked.push(structuredClone(payload)) });
      history.push(message);
      const calls = message.content.filter((block) => block.type === "toolCall");
      if (calls.length) history.push(...calls.map(toolResult));
      else if (asked < QUESTIONS.length) history.push({ role: "user", content: [{ type: "text", text: QUESTIONS[asked++]! }], timestamp: 1 });
    }
    const running = taken();
    assert.equal(running.length, REPLIES.length);
    // Pi's request hook was given each request exactly as sent.
    assert.deepEqual(hooked, running);
    // Later requests must carry the thinking the model produced, or this test proves nothing.
    assert.match(JSON.stringify(running.at(-1)), /"type":"thinking"/);
    assert.match(JSON.stringify(running.at(-1)), /"type":"redacted_thinking"/);
    await closeClaudeProcesses();

    for (let turn = 1; turn < REPLIES.length; turn++) {
      // The same turn from a process that has only been told the history.
      reply = turn;
      await ask(histories[turn]!, `restarted-${turn}`);
      await closeClaudeProcesses();
      const [restarted] = taken();
      assert.equal(firstDifference(running[turn]!, restarted!), undefined, `turn ${turn + 1}, restarted process`);
      assert.deepEqual(marked(restarted!), marked(running[turn]!), `turn ${turn + 1}, cache breakpoints`);

      // A side question about the conversation must start with everything the previous request sent.
      sideQuestion = true;
      const question: Message = { role: "user", content: [{ type: "text", text: "Side question?" }], timestamp: 1 };
      await ask([...histories[turn]!, question], `side-${turn}`, { cacheReadPrefix: true });
      sideQuestion = false;
      await closeClaudeProcesses();
      const [side] = taken();
      assert.equal(firstDifference(running[turn - 1]!, side!, true), undefined, `turn ${turn + 1}, side request`);
    }
  });
}
