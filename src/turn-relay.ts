import * as http from "node:http";
import * as https from "node:https";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AnthropicStreamEvent, NativeContentBlock, NativeMessage } from "./native-types.ts";
import type { ToolManifestEntry } from "./transcript.ts";

function copy<T>(value: T): T {
  return structuredClone(value);
}

export class AnthropicCapture {
  message?: NativeMessage;
  complete = false;
  /** Error reported inside an otherwise successful (HTTP 200) event stream. */
  error?: string;
  /** The `error.type` of that stream error, such as `overloaded_error`. */
  errorType?: string;
  private pending = "";
  private readonly decoder = new TextDecoder();
  private readonly argumentsByIndex = new Map<number, string>();

  constructor(private readonly onEvent?: (event: AnthropicStreamEvent) => void) {}

  feed(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    this.consumeFrames();
  }

  finish(): void {
    this.pending += this.decoder.decode();
    this.consumeFrames();
  }

  private consumeFrames(): void {
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(this.pending);
      if (!match) return;
      const frame = this.pending.slice(0, match.index);
      this.pending = this.pending.slice(match.index + match[0].length);
      const data = frame
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      const event = JSON.parse(data) as AnthropicStreamEvent;
      this.apply(event);
      this.onEvent?.(event);
    }
  }

  private apply(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case "message_start":
        this.message = copy(event.message);
        break;
      case "content_block_start":
        if (this.message) this.message.content[event.index] = copy(event.content_block);
        break;
      case "content_block_delta": {
        const block = this.message?.content[event.index];
        if (!block) break;
        const delta = event.delta;
        if (delta.type === "text_delta" && block.type === "text") block.text += delta.text;
        else if (delta.type === "thinking_delta" && block.type === "thinking") block.thinking += delta.thinking;
        else if (delta.type === "signature_delta" && block.type === "thinking") {
          block.signature = (block.signature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && block.type === "tool_use") {
          this.argumentsByIndex.set(event.index, (this.argumentsByIndex.get(event.index) ?? "") + delta.partial_json);
        }
        break;
      }
      case "content_block_stop": {
        const block = this.message?.content[event.index];
        if (block?.type === "tool_use" && this.argumentsByIndex.has(event.index)) {
          const raw = this.argumentsByIndex.get(event.index) ?? "";
          block.input = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
          this.argumentsByIndex.delete(event.index);
        }
        break;
      }
      case "message_delta":
        if (this.message) {
          Object.assign(this.message, event.delta);
          if (event.usage) this.message.usage = { ...this.message.usage, ...event.usage } as NativeMessage["usage"];
        }
        break;
      case "message_stop":
        this.complete = !!this.message?.stop_reason && this.argumentsByIndex.size === 0;
        break;
      case "error": {
        const { type, message } = event.error ?? {};
        this.errorType = type;
        this.error = [type, message].filter(Boolean).join(": ") || "unknown stream error";
        break;
      }
    }
  }
}

interface Destroyable {
  destroy(error?: Error): void;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
]);

const STRIPPED_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding", "server", "date"]);

// agent-default (not a user rule): 2026-12-08
// Node's Happy Eyeballs default (250-500 ms) aborts IPv4 connects before macOS's
// first 1 s SYN retransmit when IPv6 returns EHOSTUNREACH on IPv4-only Wi-Fi.
const UPSTREAM_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 5_000;

// agent-default (not a user rule): 2026-12-26
// How many times one turn's request is sent again after Anthropic's end rejects the upload.
// Measured on the connection that prompted this, with 20 MB requests: 10 of 150 were rejected
// on the first attempt, and 1 of 150 on all three. Pi's own retry still covers what is left.
const UPLOAD_RESEND_LIMIT = 2;

/**
 * Whether a failed upstream request can be sent again unchanged, because the server cannot have
 * acted on it. A network that corrupts bytes on the way makes the server's TLS layer reject the
 * stream ("bad record mac") and close the connection, which the sender sees as that alert or, if
 * it was still writing, as a broken pipe or a reset. In each case the request never arrived whole.
 * A connection that drops after the whole request was written is different: the server may be
 * working on it, so that failure is left to the caller.
 */
export function uploadRejected(error: unknown, bodyWritten: boolean): boolean {
  if (!(error instanceof Error)) return false;
  const code = String((error as { code?: unknown }).code ?? "");
  if (code.includes("BAD_RECORD_MAC") || /bad record mac/iu.test(error.message)) return true;
  return !bodyWritten && (code === "EPIPE" || code === "ECONNRESET");
}

type UpstreamRequestOptions = https.RequestOptions & {
  autoSelectFamilyAttemptTimeout?: number;
};

/**
 * Describe a relay failure without losing what Node puts outside `message`:
 * connection errors carry their reason in `code`, and a connection attempt to
 * every address of a host fails with an `AggregateError` that has no message.
 */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  let text = error.message ? `${error.name}: ${error.message}` : error.name;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && !text.includes(code)) text += ` (${code})`;
  if (error instanceof AggregateError && error.errors.length > 0) {
    text += ` [${error.errors.map(describeFailure).join("; ")}]`;
  }
  return text;
}

export const INERT_TOOL_DENIAL = "Denied: Claude Code tools are inert; only Pi executes tools.";

export class TurnRelay {
  capture: AnthropicCapture;
  used = false;
  /** The current turn's request was sent to Anthropic, so it may have been charged. */
  forwarded = false;
  /**
   * Pi's tools, served to Claude Code as an MCP server at `mcpUrl` so it can
   * describe and request them. Calls are denied; only Pi executes tools.
   */
  toolInventory: readonly ToolManifestEntry[] = [];
  denied = 0;
  status?: number;
  requestId?: string;
  failure?: string;
  /** The upstream request failed before Anthropic sent a response status. */
  upstreamFailed = false;
  /** How many times this turn's request was sent again after its upload was rejected. */
  resends = 0;
  errorBody = Buffer.alloc(0);
  originalRequestBody?: Buffer;
  requestBody?: Buffer;

  private readonly upstream: URL;
  private readonly prefix = `/turn/${randomBytes(32).toString("base64url")}`;
  private readonly server: http.Server;
  private readonly sockets = new Set<Destroyable>();
  private readonly active = new Set<Promise<void>>();
  private cancelled = false;
  private closed = false;
  private baseUrl?: string;
  private transformRequest?: (body: Buffer) => Buffer | Promise<Buffer>;
  private onResponse?: (status: number, headers: Record<string, string>) => void | Promise<void>;
  private requestBetas: string[] = [];

  constructor(
    upstream = "https://api.anthropic.com",
    private readonly timeoutMs = 180_000,
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer,
    requestBetas: string[] = [],
  ) {
    this.upstream = new URL(upstream);
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(this.upstream.hostname);
    if (
      (this.upstream.protocol !== "https:" && !(this.upstream.protocol === "http:" && loopback)) ||
      this.upstream.username ||
      this.upstream.password ||
      this.upstream.search ||
      this.upstream.hash
    ) {
      throw new Error("Claude Code upstream must be HTTPS or a loopback HTTP fixture");
    }
    this.capture = new AnthropicCapture(onEvent);
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.server = http.createServer((request, response) => {
      // Inventory requests belong to the worker, not to a turn: Claude Code
      // can list tools while a turn is armed or between turns.
      if (this.isMcpRequest(request)) {
        void this.handleMcp(request, response).catch(() => response.destroy());
        return;
      }
      const operation = this.handle(request, response).finally(() => this.active.delete(operation));
      this.active.add(operation);
    });
  }

  /** Arm the persistent relay for one new Claude turn. */
  beginTurn(
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer | Promise<Buffer>,
    requestBetas: string[] = [],
    onResponse?: (status: number, headers: Record<string, string>) => void | Promise<void>,
  ): void {
    if (this.closed) throw new Error("Claude Code turn relay is closed");
    if (this.active.size > 0) throw new Error("Claude Code turn relay still has an active request");
    this.capture = new AnthropicCapture(onEvent);
    this.used = false;
    this.forwarded = false;
    this.denied = 0;
    this.status = undefined;
    this.requestId = undefined;
    this.failure = undefined;
    this.upstreamFailed = false;
    this.resends = 0;
    this.errorBody = Buffer.alloc(0);
    this.originalRequestBody = undefined;
    this.requestBody = undefined;
    this.transformRequest = transformRequest;
    this.onResponse = onResponse;
    this.requestBetas = requestBetas;
    this.cancelled = false;
  }

  /** Disarm the current turn without closing the worker-scoped HTTP server. */
  finishTurn(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const socket of this.sockets) socket.destroy(new Error("Claude Code request aborted"));
    this.sockets.clear();
    this.server.closeAllConnections?.();
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}${this.prefix}`;
    return this.baseUrl;
  }

  /** Streamable HTTP MCP endpoint for Pi's inert tool inventory; available after `start()`. */
  get mcpUrl(): string {
    if (!this.baseUrl) throw new Error("Claude Code turn relay has not started");
    return `${this.baseUrl}/mcp`;
  }

  errorText(): string {
    if (this.capture.error) return this.capture.error;
    const text = this.errorBody.toString("utf8");
    try {
      const payload = JSON.parse(text) as { error?: { message?: unknown } };
      return typeof payload.error?.message === "string" ? payload.error.message : text;
    } catch {
      return text;
    }
  }

  abort(): void {
    this.finishTurn();
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) return resolve();
      this.server.close(() => resolve());
    });
    await this.settled();
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "POST" || requestUrl.pathname !== `${this.prefix}/v1/messages` || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }

    if (this.cancelled || this.used) {
      this.denied += 1;
      const body = Buffer.from(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "PI_CLAUDE_CODE_TURN_RELAY_CONSUMED" },
        }),
      );
      response.writeHead(400, { "content-type": "application/json", "content-length": body.length }).end(body);
      return;
    }
    this.used = true;
    this.sockets.add(request);
    this.sockets.add(response);

    let upstreamRequest: http.ClientRequest | undefined;
    let upstreamResponse: http.IncomingMessage | undefined;
    try {
      let body = await this.readBody(request);
      this.originalRequestBody = Buffer.from(body);
      if (this.transformRequest) body = await this.transformRequest(body);
      this.requestBody = Buffer.from(body);
      if (this.cancelled) return;

      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
      }
      headers["accept-encoding"] = "identity";
      headers["content-length"] = body.length;
      if (this.requestBetas.length > 0) {
        const existing = Array.isArray(headers["anthropic-beta"])
          ? headers["anthropic-beta"].join(",")
          : String(headers["anthropic-beta"] ?? "");
        headers["anthropic-beta"] = [
          ...new Set([
            ...existing.split(",").map((value) => value.trim()).filter(Boolean),
            ...this.requestBetas,
          ]),
        ].join(",");
      }

      const pathPrefix = this.upstream.pathname.replace(/\/$/u, "");
      const transport = this.upstream.protocol === "https:" ? https : http;
      const requestOptions: UpstreamRequestOptions = {
        protocol: this.upstream.protocol,
        hostname: this.upstream.hostname,
        port: this.upstream.port || undefined,
        method: "POST",
        path: `${pathPrefix}/v1/messages${requestUrl.search}`,
        headers,
        timeout: this.timeoutMs,
        autoSelectFamilyAttemptTimeout: UPSTREAM_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
      };
      this.forwarded = true;
      for (;;) {
        const attempt = transport.request(requestOptions);
        upstreamRequest = attempt;
        this.sockets.add(attempt);
        attempt.once("timeout", () => {
          const error = new Error("Claude Code upstream request timed out");
          upstreamResponse?.destroy(error);
          attempt.destroy(error);
        });
        try {
          upstreamResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
            attempt.once("response", resolve);
            attempt.once("error", reject);
            attempt.end(body);
          });
          break;
        } catch (error) {
          this.sockets.delete(attempt);
          attempt.destroy();
          const again =
            !this.cancelled && this.resends < UPLOAD_RESEND_LIMIT && uploadRejected(error, attempt.writableFinished);
          if (!again) throw error;
          // The same bytes on a new connection: nothing about the turn has changed.
          this.resends += 1;
        }
      }
      this.sockets.add(upstreamResponse);
      this.status = upstreamResponse.statusCode;
      this.requestId =
        String(upstreamResponse.headers["request-id"] ?? upstreamResponse.headers["x-request-id"] ?? "") || undefined;

      if (this.onResponse) {
        const seen: Record<string, string> = {};
        for (const [name, value] of Object.entries(upstreamResponse.headers)) {
          if (value !== undefined) seen[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        await this.onResponse(upstreamResponse.statusCode ?? 0, seen);
      }

      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase()) && value !== undefined) responseHeaders[name] = value;
      }
      responseHeaders.connection = "close";
      response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);

      for await (const rawChunk of upstreamResponse) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (this.status === 200) this.capture.feed(chunk);
        else if (this.errorBody.length < 65_536) {
          this.errorBody = Buffer.concat([this.errorBody, chunk]).subarray(0, 65_536);
        }
        if (!response.write(chunk)) await this.waitForDrain(response);
      }
      if (this.status === 200) this.capture.finish();
      response.end();
    } catch (error) {
      this.failure = describeFailure(error);
      this.upstreamFailed = upstreamRequest !== undefined && this.status === undefined && !this.cancelled;
      if (!response.headersSent) response.writeHead(this.cancelled ? 499 : 502).end();
      else response.destroy();
    } finally {
      if (upstreamRequest) this.sockets.delete(upstreamRequest);
      if (upstreamResponse) this.sockets.delete(upstreamResponse);
      this.sockets.delete(request);
      this.sockets.delete(response);
      upstreamRequest?.destroy();
    }
  }

  private isMcpRequest(request: http.IncomingMessage): boolean {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    return path === `${this.prefix}/mcp` && !request.headers.origin;
  }

  /** Answer one MCP JSON-RPC message. Only the tool inventory is served. */
  private async handleMcp(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      // No server-initiated stream: the inventory never changes for a worker.
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    let message: { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown } };
    try {
      message = JSON.parse((await this.readBody(request)).toString("utf8")) as typeof message;
    } catch {
      message = {};
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.method !== "string") {
      const body = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      response.writeHead(400, { "content-type": "application/json" }).end(body);
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }

    let reply: Record<string, unknown>;
    if (message.method === "initialize") {
      const requested = message.params?.protocolVersion;
      reply = {
        result: {
          protocolVersion: typeof requested === "string" ? requested : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "pi-inert-tool-inventory", version: "1" },
        },
      };
    } else if (message.method === "tools/list") {
      reply = { result: { tools: this.toolInventory } };
    } else if (message.method === "tools/call") {
      reply = { result: { isError: true, content: [{ type: "text", text: INERT_TOOL_DENIAL }] } };
    } else if (message.method === "ping") {
      reply = { result: {} };
    } else {
      reply = { error: { code: -32601, message: "Method not found" } };
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply });
    response.writeHead(200, { "content-type": "application/json" }).end(body);
  }

  private async waitForDrain(response: http.ServerResponse): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        response.off("drain", onDrain);
        response.off("close", onClose);
        response.off("error", onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Claude Code disconnected from the turn relay"));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      response.once("drain", onDrain);
      response.once("close", onClose);
      response.once("error", onError);
    });
  }

  private async readBody(request: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const rawChunk of request) chunks.push(Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk));
    return Buffer.concat(chunks);
  }
}
