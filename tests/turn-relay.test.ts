import assert from "node:assert/strict";
import * as http from "node:http";
import test from "node:test";
import { describeFailure, TurnRelay, uploadRejected } from "../src/turn-relay.ts";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing address");
      resolve(address.port);
    });
  });
}

test("relays one upstream Messages request and captures its SSE response", async () => {
  const upstreamBodies: string[] = [];
  const upstreamBetas: string[] = [];
  const upstream = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    upstreamBodies.push(body);
    upstreamBetas.push(String(request.headers["anthropic-beta"] ?? ""));
    response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_test" });
    const usage = {
      input_tokens: 2,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    const events = [
      { type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
      { type: "message_stop" },
    ];
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const upstreamPort = await listen(upstream);
  const observed: string[] = [];
  const relay = new TurnRelay(
    `http://127.0.0.1:${upstreamPort}`,
    5_000,
    (event) => observed.push(event.type),
    (body) => Buffer.from(JSON.stringify({ ...JSON.parse(body.toString("utf8")), rewritten: true })),
    ["native-tools-test"],
  );

  try {
    const baseUrl = await relay.start();
    const first = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "anthropic-beta": "existing-test" },
      body: "{}",
    });
    assert.equal(first.status, 200);
    await first.text();
    const second = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(second.status, 400);
    await relay.settled();

    assert.equal(upstreamBodies.length, 1);
    assert.deepEqual(JSON.parse(upstreamBodies[0]!), { rewritten: true });
    assert.deepEqual(JSON.parse(relay.originalRequestBody!.toString("utf8")), {});
    assert.equal(upstreamBetas[0], "existing-test,native-tools-test");
    assert.equal(relay.used, true);
    assert.equal(relay.denied, 1);
    assert.equal(relay.capture.complete, true);
    assert.equal(relay.capture.message?.content[0]?.type, "text");
    assert.equal((relay.capture.message?.content[0] as { text: string }).text, "hello");
    assert.equal(relay.requestId, "req_test");
    assert.deepEqual(observed.at(-1), "message_stop");

    relay.finishTurn();
    const nextObserved: string[] = [];
    relay.beginTurn((event) => nextObserved.push(event.type));
    const next = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: '{"turn":2}' });
    assert.equal(next.status, 200);
    await next.text();
    await relay.settled();
    assert.equal(upstreamBodies.length, 2);
    assert.deepEqual(JSON.parse(upstreamBodies[1]!), { turn: 2 });
    assert.equal(relay.denied, 0);
    assert.equal(relay.capture.complete, true);
    assert.equal(nextObserved.at(-1), "message_stop");
  } finally {
    await relay.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("surfaces an error event from an otherwise successful SSE stream", async () => {
  const upstream = http.createServer(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const usage = { input_tokens: 2, output_tokens: 0 };
    response.end(
      [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } })}\n\n`,
        `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`,
      ].join(""),
    );
  });
  const upstreamPort = await listen(upstream);
  const relay = new TurnRelay(`http://127.0.0.1:${upstreamPort}`, 5_000);

  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    await response.text();
    await relay.settled();

    assert.equal(relay.capture.complete, false);
    assert.equal(relay.errorText(), "overloaded_error: Overloaded");
  } finally {
    await relay.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("describes relay failures with their error code and nested errors", () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });
  assert.equal(describeFailure(refused), "Error: connect ECONNREFUSED 127.0.0.1:1");
  const timeout = Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:443"), { code: "ETIMEDOUT" });
  const every = Object.assign(new AggregateError([refused, timeout]), { code: "ETIMEDOUT" });
  assert.equal(
    describeFailure(every),
    "AggregateError (ETIMEDOUT) [Error: connect ECONNREFUSED 127.0.0.1:1; Error: connect ETIMEDOUT 10.0.0.1:443]",
  );
  assert.equal(describeFailure(Object.assign(new Error(""), { code: "ECONNRESET" })), "Error (ECONNRESET)");
  assert.equal(describeFailure("nope"), "UnknownError");
});

test("destroys a hanging upstream request when timeoutMs elapses", async () => {
  const upstream = http.createServer(async (request) => {
    for await (const _chunk of request);
    // Intentionally never respond so the upstream socket times out.
  });
  const upstreamPort = await listen(upstream);
  const relay = new TurnRelay(`http://127.0.0.1:${upstreamPort}`, 100);

  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(1_000),
    });
    assert.equal(response.status, 502);
    await response.text();
    await relay.settled();

    assert.equal(relay.status, undefined);
    assert.equal(relay.upstreamFailed, true);
    assert.match(relay.failure ?? "", /timed out/);
  } finally {
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("destroys a stalled upstream SSE stream when timeoutMs elapses", async () => {
  const upstream = http.createServer(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const usage = { input_tokens: 2, output_tokens: 0 };
    response.write(
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } })}\n\n`,
    );
    // Intentionally stall before message_stop.
  });
  const upstreamPort = await listen(upstream);
  const relay = new TurnRelay(`http://127.0.0.1:${upstreamPort}`, 100);

  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(1_000),
    });
    assert.equal(response.status, 200);
    try {
      await response.text();
    } catch (error) {
      if ((error as { name?: string })?.name === "TimeoutError") throw error;
    }
    await relay.settled();

    assert.equal(relay.status, 200);
    assert.equal(relay.capture.complete, false);
    assert.match(relay.failure ?? "", /timed out/);
  } finally {
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("passes a generous autoSelectFamilyAttemptTimeout on upstream requests", async () => {
  const upstream = http.createServer(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end();
  });
  const upstreamPort = await listen(upstream);
  const relay = new TurnRelay(`http://127.0.0.1:${upstreamPort}`, 5_000);
  const agent = http.globalAgent as unknown as {
    createConnection: (options: Record<string, unknown>, callback?: unknown) => unknown;
  };
  const originalCreateConnection = agent.createConnection;
  let seenAttemptTimeout: unknown;
  agent.createConnection = function (options, callback) {
    seenAttemptTimeout = options.autoSelectFamilyAttemptTimeout;
    return originalCreateConnection.call(this, options, callback);
  };

  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    await response.text();
    await relay.settled();

    assert.equal(typeof seenAttemptTimeout, "number", "expected autoSelectFamilyAttemptTimeout to be set");
    assert.ok((seenAttemptTimeout as number) >= 5_000, `expected >= 5000 ms, got ${String(seenAttemptTimeout)}`);
  } finally {
    agent.createConnection = originalCreateConnection;
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("serves Pi's tool inventory as an inert MCP server beside the Messages route", async () => {
  const relay = new TurnRelay("http://127.0.0.1:9", 5_000);
  relay.toolInventory = [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: {} } }];
  const rpc = async (url: string, message: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(message) });

  try {
    await relay.start();
    const url = relay.mcpUrl;

    const initialize = await rpc(url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(initialize.status, 200);
    const initialized = (await initialize.json()) as { id: number; result: Record<string, unknown> };
    assert.equal(initialized.id, 1);
    assert.equal(initialized.result.protocolVersion, "2025-11-25");
    assert.deepEqual(initialized.result.capabilities, { tools: {} });

    const notification = await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notification.status, 202);
    assert.equal((await fetch(url)).status, 405);

    const list = (await (await rpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as {
      result: { tools: unknown };
    };
    assert.deepEqual(list.result.tools, relay.toolInventory);

    const call = (await (
      await rpc(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: {} } })
    ).json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0]!.text, /only Pi executes tools/);

    const unknown = (await (await rpc(url, { jsonrpc: "2.0", id: 4, method: "resources/list" })).json()) as {
      error: { code: number };
    };
    assert.equal(unknown.error.code, -32601);

    // The inventory is not reachable without the relay's secret path or from a browser origin.
    const origin = new URL(url).origin;
    assert.equal((await rpc(`${origin}/mcp`, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status, 404);
    assert.equal(
      (await rpc(url, { jsonrpc: "2.0", id: 6, method: "tools/list" }, { origin: "https://example.com" })).status,
      404,
    );

    // Inventory traffic is not a Messages turn.
    assert.equal(relay.used, false);
    assert.equal(relay.forwarded, false);
  } finally {
    await relay.close();
  }
});

const SSE_REPLY = [
  { type: "message_start", message: { id: "m1", role: "assistant", content: [], usage: { input_tokens: 2, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 2, output_tokens: 1 } },
  { type: "message_stop" },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("");

// Large enough that the sender is still writing when the upstream closes the connection.
const LARGE_BODY = JSON.stringify({ model: "m", padding: "x".repeat(24_000_000) });

test("sends a request again when the upstream drops the connection part-way through the upload", async () => {
  const received: number[] = [];
  const upstream = http.createServer(async (request, response) => {
    const attempt = received.push(0);
    if (attempt === 1) {
      // What a server does on a corrupted TLS record: stop reading and close.
      request.once("data", () => request.socket.destroy());
      return;
    }
    for await (const chunk of request) received[attempt - 1] += chunk.length;
    response.writeHead(200, { "content-type": "text/event-stream" }).end(SSE_REPLY);
  });
  const relay = new TurnRelay(`http://127.0.0.1:${await listen(upstream)}`, 10_000);
  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: LARGE_BODY });
    assert.equal(response.status, 200);
    await response.text();
    await relay.settled();

    assert.equal(relay.resends, 1);
    assert.equal(received.length, 2);
    assert.equal(received[1], Buffer.byteLength(LARGE_BODY), "the second attempt carries the whole request");
    assert.equal(relay.upstreamFailed, false);
    assert.equal(relay.capture.complete, true);
  } finally {
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("gives up after two more attempts when every upload is dropped", async () => {
  let attempts = 0;
  const upstream = http.createServer((request) => {
    attempts += 1;
    request.once("data", () => request.socket.destroy());
  });
  const relay = new TurnRelay(`http://127.0.0.1:${await listen(upstream)}`, 10_000);
  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: LARGE_BODY });
    assert.equal(response.status, 502);
    await response.text();
    await relay.settled();

    assert.equal(attempts, 3);
    assert.equal(relay.resends, 2);
    assert.equal(relay.upstreamFailed, true);
    assert.match(relay.failure ?? "", /EPIPE|ECONNRESET/);
  } finally {
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("does not send a request again once the upstream has received all of it", async () => {
  let attempts = 0;
  const upstream = http.createServer(async (request) => {
    attempts += 1;
    for await (const _chunk of request);
    // The whole request arrived, so the server may be acting on it.
    request.socket.destroy();
  });
  const relay = new TurnRelay(`http://127.0.0.1:${await listen(upstream)}`, 10_000);
  try {
    const baseUrl = await relay.start();
    const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: LARGE_BODY });
    assert.equal(response.status, 502);
    await response.text();
    await relay.settled();

    assert.equal(attempts, 1);
    assert.equal(relay.resends, 0);
    assert.equal(relay.upstreamFailed, true);
  } finally {
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("recognises a rejected upload by what the sender saw", () => {
  const alert = Object.assign(
    new Error("C0F2:error:0A0003FC:SSL routines:ssl3_read_bytes:ssl/tls alert bad record mac:SSL alert number 20"),
    { code: "ERR_SSL_SSL/TLS_ALERT_BAD_RECORD_MAC" },
  );
  // The alert means the server refused the stream, whether or not the sender had finished writing.
  assert.equal(uploadRejected(alert, false), true);
  assert.equal(uploadRejected(alert, true), true);
  const pipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  assert.equal(uploadRejected(pipe, false), true);
  assert.equal(uploadRejected(pipe, true), false);
  const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  assert.equal(uploadRejected(reset, false), true);
  assert.equal(uploadRejected(reset, true), false);
  assert.equal(uploadRejected(new Error("Claude Code upstream request timed out"), false), false);
  assert.equal(uploadRejected(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), false), false);
  assert.equal(uploadRejected("nope", false), false);
});
