import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Implementation, JSONRPCMessage, ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { attachResponseCapture, describeMessage, scanResponsesDetailed } from "./callLog.js";

export const MODERN_PROTOCOL_VERSIONS = ["2026-07-28"] as const;
export const LATEST_MODERN_PROTOCOL_VERSION = "2026-07-28";

export const LEGACY_PROTOCOL_VERSIONS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
]);

export const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
export const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
export const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
export const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";

export const MCP_PROTOCOL_VERSION_HEADER = "mcp-protocol-version";
export const MCP_METHOD_HEADER = "mcp-method";
export const MCP_NAME_HEADER = "mcp-name";

const ROUTING_HEADER_NAMES = new Set([
  MCP_PROTOCOL_VERSION_HEADER,
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
]);

const NAME_BEARING_METHODS: Record<string, string> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
};

const CACHEABLE_METHODS = new Set([
  "server/discover",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

const MODERN_REMOVED_METHODS = new Set([
  "initialize",
  "logging/setLevel",
  "ping",
  "resources/subscribe",
  "resources/unsubscribe",
]);

export const JSONRPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  HEADER_MISMATCH: -32020,
  MISSING_REQUIRED_CLIENT_CAPABILITY: -32021,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const;

const ERROR_CODE_HTTP_STATUS: Record<number, number> = {
  [JSONRPC_ERROR_CODES.PARSE_ERROR]: 400,
  [JSONRPC_ERROR_CODES.INVALID_REQUEST]: 400,
  [JSONRPC_ERROR_CODES.INVALID_PARAMS]: 400,
  [JSONRPC_ERROR_CODES.HEADER_MISMATCH]: 400,
  [JSONRPC_ERROR_CODES.MISSING_REQUIRED_CLIENT_CAPABILITY]: 400,
  [JSONRPC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION]: 400,
  [JSONRPC_ERROR_CODES.METHOD_NOT_FOUND]: 404,
};

const DiscoverRequestSchema = z.object({
  method: z.literal("server/discover"),
  params: z.record(z.string(), z.unknown()).nullable().optional(),
});

const B64_SENTINEL_RE = /^=\?base64\?(?<payload>.*)\?=$/;

export interface ModernServerMetadata {
  serverInfo: Implementation;
  instructions?: string;
  /** Capability values that explicitly override SDK-inferred capabilities. */
  capabilities?: ServerCapabilities;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeCapabilityOverrides(
  base: ServerCapabilities,
  overrides: ServerCapabilities
): ServerCapabilities {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, override] of Object.entries(overrides as Record<string, unknown>)) {
    const existing = merged[key];
    merged[key] = isPlainObject(existing) && isPlainObject(override)
      ? { ...existing, ...override }
      : override;
  }
  return merged as ServerCapabilities;
}

/**
 * Decode an HTTP header value, unwrapping `=?base64?...?=` sentinels used by MCP 2026-07-28.
 */
export function decodeHeaderValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const match = B64_SENTINEL_RE.exec(value);
  if (!match?.groups) return value;
  const payload = match.groups.payload;
  try {
    const buf = Buffer.from(payload, "base64");
    if (buf.toString("base64") !== payload) return undefined;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return text;
  } catch {
    return undefined;
  }
}

/**
 * Detect duplicated MCP routing headers (`Mcp-Protocol-Version`, `Mcp-Method`, `Mcp-Name`)
 * using raw HTTP headers before Node.js folds or joins them.
 */
export function findDuplicatedRoutingHeader(rawHeaders: string[]): string | undefined {
  const seen = new Set<string>();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i].toLowerCase();
    if (ROUTING_HEADER_NAMES.has(key)) {
      if (seen.has(key)) return key;
      seen.add(key);
    }
  }
  return undefined;
}

/**
 * Stamp required 2026-07-28 result fields (`resultType`, `ttlMs`/`cacheScope`, `_meta.serverInfo`).
 */
export function shapeModernResult(
  method: string,
  result: Record<string, unknown>,
  serverInfo: Implementation
): Record<string, unknown> {
  const shaped: Record<string, unknown> = { ...result };

  if (CACHEABLE_METHODS.has(method)) {
    if (shaped.ttlMs === undefined) shaped.ttlMs = 0;
    if (shaped.cacheScope === undefined) shaped.cacheScope = "private";
  }

  if (shaped.resultType === undefined || shaped.resultType === null) {
    shaped.resultType = "complete";
  }

  const rawMeta = shaped._meta;
  if (rawMeta === undefined || rawMeta === null) {
    shaped._meta = { [SERVER_INFO_META_KEY]: serverInfo };
  } else if (isPlainObject(rawMeta) && (rawMeta[SERVER_INFO_META_KEY] === undefined || rawMeta[SERVER_INFO_META_KEY] === null)) {
    shaped._meta = { ...rawMeta, [SERVER_INFO_META_KEY]: serverInfo };
  }

  return shaped;
}

/**
 * Register the `server/discover` request handler on an `McpServer` instance.
 */
export function registerDiscoverHandler(mcpServer: McpServer, meta: ModernServerMetadata): void {
  const rawServer = mcpServer.server as unknown as { getCapabilities?: () => ServerCapabilities };
  const inferredCapabilities =
    typeof rawServer.getCapabilities === "function" ? rawServer.getCapabilities() : {};
  // The SDK automatically sets tools.listChanged=true when tools are registered,
  // but this server has no subscriptions/listen handler. Disable that inferred
  // capability by default; callers may explicitly override it.
  const defaultedCapabilities = mergeCapabilityOverrides(inferredCapabilities, { tools: { listChanged: false } });
  const capabilities = meta.capabilities === undefined
    ? defaultedCapabilities
    : mergeCapabilityOverrides(defaultedCapabilities, meta.capabilities);
  mcpServer.server.registerCapabilities(capabilities);

  mcpServer.server.setRequestHandler(DiscoverRequestSchema as any, async () => {
    const result: Record<string, unknown> = {
      supportedVersions: [...MODERN_PROTOCOL_VERSIONS],
      capabilities,
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "private",
      _meta: {
        [SERVER_INFO_META_KEY]: meta.serverInfo,
      },
    };
    if (meta.instructions !== undefined) {
      result.instructions = meta.instructions;
    }
    return result as any;
  });
}

function hasModernMeta(body: unknown): boolean {
  if (!isPlainObject(body) || !isPlainObject(body.params)) return false;
  const meta = body.params._meta;
  return isPlainObject(meta) && PROTOCOL_VERSION_META_KEY in meta;
}

function getHeaderSingle(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Determine whether an incoming HTTP POST `/mcp` request should be handled by the
 * 2026-07-28 stateless path rather than the legacy `StreamableHTTPServerTransport`.
 */
export function shouldHandleModernHttp(req: IncomingMessage, parsed: unknown): boolean {
  const versionHeader = getHeaderSingle(req, MCP_PROTOCOL_VERSION_HEADER);
  if (isPlainObject(parsed) && parsed.method === "server/discover") {
    return true;
  }
  if (hasModernMeta(parsed)) {
    return true;
  }
  if (versionHeader !== undefined) {
    return !LEGACY_PROTOCOL_VERSIONS.has(versionHeader);
  }
  return false;
}

function acceptsJson(req: IncomingMessage): boolean {
  const accept = getHeaderSingle(req, "accept");
  if (!accept) return false;
  const lower = accept.toLowerCase();
  return lower.includes("application/json") || lower.includes("*/*") || lower.includes("application/*");
}

function isValidJsonRpcId(id: unknown): id is string | number {
  if (typeof id === "string") return true;
  if (typeof id === "number") return Number.isInteger(id);
  return false;
}

function makeJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): Record<string, unknown> {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function httpStatusForErrorCode(code: number): number {
  return ERROR_CODE_HTTP_STATUS[code] ?? 200;
}

/**
 * Ephemeral in-process transport used to dispatch a single JSON-RPC request through an `McpServer`.
 */
class SingleExchangeTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  sessionId?: string;
  private resolveResponse?: (msg: JSONRPCMessage) => void;

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.resolveResponse && ("result" in message || "error" in message)) {
      const resolve = this.resolveResponse;
      this.resolveResponse = undefined;
      resolve(message);
    }
  }

  dispatch(request: JSONRPCMessage): Promise<JSONRPCMessage> {
    return new Promise((resolve, reject) => {
      if (!this.onmessage) {
        reject(new Error("Transport not connected"));
        return;
      }
      this.resolveResponse = resolve;
      try {
        this.onmessage(request);
      } catch (err) {
        this.resolveResponse = undefined;
        reject(err);
      }
    });
  }
}

interface LadderRejection {
  code: number;
  message: string;
  data?: unknown;
}

function unsupportedProtocolRejection(requested: string): LadderRejection {
  return {
    code: JSONRPC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
    message: "Unsupported protocol version",
    data: {
      supported: [...MODERN_PROTOCOL_VERSIONS],
      requested,
    },
  };
}

function classifyInboundHttpRequest(
  req: IncomingMessage,
  body: Record<string, unknown>
): { protocolVersion: string } | LadderRejection {
  const params = body.params;
  const meta = isPlainObject(params) ? params._meta : undefined;
  if (!isPlainObject(meta)) {
    return {
      code: JSONRPC_ERROR_CODES.INVALID_PARAMS,
      message: `params._meta must be an object carrying the required '${PROTOCOL_VERSION_META_KEY}' and '${CLIENT_CAPABILITIES_META_KEY}' envelope keys`,
    };
  }

  const missing: string[] = [];
  if (!(PROTOCOL_VERSION_META_KEY in meta)) missing.push(PROTOCOL_VERSION_META_KEY);
  if (!(CLIENT_CAPABILITIES_META_KEY in meta)) missing.push(CLIENT_CAPABILITIES_META_KEY);
  if (missing.length > 0) {
    return {
      code: JSONRPC_ERROR_CODES.INVALID_PARAMS,
      message: `params._meta is missing the required envelope key(s): ${missing.join(", ")}`,
    };
  }

  const protocolVersion = meta[PROTOCOL_VERSION_META_KEY];
  const versionHeader = getHeaderSingle(req, MCP_PROTOCOL_VERSION_HEADER);
  if (versionHeader === undefined || versionHeader !== protocolVersion) {
    return {
      code: JSONRPC_ERROR_CODES.HEADER_MISMATCH,
      message: `${MCP_PROTOCOL_VERSION_HEADER} header does not match the request envelope's protocol version`,
    };
  }

  const method = body.method;
  const methodHeader = getHeaderSingle(req, MCP_METHOD_HEADER);
  if (methodHeader !== method) {
    return {
      code: JSONRPC_ERROR_CODES.HEADER_MISMATCH,
      message: `${MCP_METHOD_HEADER} header does not match the request body's method`,
    };
  }

  if (typeof method === "string" && method in NAME_BEARING_METHODS && isPlainObject(params)) {
    const paramKey = NAME_BEARING_METHODS[method];
    const bodyValue = params[paramKey];
    if (bodyValue !== undefined && bodyValue !== null) {
      const decodedName = decodeHeaderValue(getHeaderSingle(req, MCP_NAME_HEADER));
      if (decodedName !== bodyValue) {
        return {
          code: JSONRPC_ERROR_CODES.HEADER_MISMATCH,
          message: `${MCP_NAME_HEADER} header does not match the request body's '${paramKey}' parameter`,
        };
      }
    }
  }

  if (typeof protocolVersion !== "string") {
    return {
      code: JSONRPC_ERROR_CODES.INVALID_PARAMS,
      message: "the protocol-version envelope value must be a string",
    };
  }

  if (!(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(protocolVersion)) {
    return unsupportedProtocolRejection(protocolVersion);
  }

  return { protocolVersion };
}

function logModernCall(
  start: number,
  req: Record<string, unknown> | undefined,
  res: ServerResponse,
  responseBody: string
): void {
  const elapsedMs = Math.round(performance.now() - start);
  const info = req ? describeMessage(req) : { method: "invalid_payload", id: null };
  const isQuiet = process.env.MCP_LOG_QUIET === "1";

  if (info.id === null || info.id === undefined) {
    const isError = res.statusCode >= 400;
    if (!isQuiet || isError) {
      const logData: Record<string, unknown> = {
        ...info,
        http: res.statusCode,
        outcome: isError ? "http_error" : "accepted",
        ms: elapsedMs,
        transport: "http",
      };
      if (isError) {
        logData.error_code = "http_error";
        logData.error_reason = "http_status";
      }
      console.error(`mcp_call ${JSON.stringify(logData)}`);
    }
    return;
  }

  const wantedIds = new Set([info.id]);
  const outcomes = scanResponsesDetailed(responseBody, wantedIds);
  const analysis = outcomes.get(info.id);
  const outcome =
    analysis?.outcome ?? (res.statusCode >= 400 ? "http_error" : "n/a");
  const isToolCall = info.method === "tools/call";
  const isError = res.statusCode >= 400 || (typeof outcome === "string" && outcome.endsWith("_error"));
  if (!isQuiet || isToolCall || isError) {
    const logData: Record<string, unknown> = {
      ...info,
      http: res.statusCode,
      outcome,
      ms: elapsedMs,
      transport: "http",
    };
    if (analysis?.cache) logData.cache = analysis.cache;
    if (analysis?.error_code !== undefined) logData.error_code = analysis.error_code;
    if (analysis?.error_reason) logData.error_reason = analysis.error_reason;
    if (res.statusCode >= 400) {
      logData.error_code ??= "http_error";
      logData.error_reason ??= "http_status";
    }
    console.error(`mcp_call ${JSON.stringify(logData)}`);
  }
}

/**
 * Handle an HTTP POST `/mcp` request following MCP protocol 2026-07-28.
 */
export async function handleModernHttpPost(
  req: IncomingMessage,
  res: ServerResponse,
  raw: string,
  parsed: unknown,
  createServer: () => McpServer,
  meta: ModernServerMetadata
): Promise<void> {
  const start = performance.now();
  const capture = attachResponseCapture(res);

  let logged = false;
  const reqObj = isPlainObject(parsed) ? parsed : undefined;
  const emitLog = () => {
    if (logged) return;
    logged = true;
    logModernCall(start, reqObj, res, capture.getCapturedText());
  };
  res.on("finish", emitLog);
  res.on("close", emitLog);

  const sendJson = (status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };

  if (!acceptsJson(req)) {
    res.writeHead(406, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Acceptable: Accept must include application/json" }));
    return;
  }

  if (parsed === undefined || !raw.trim()) {
    sendJson(400, makeJsonRpcError(null, JSONRPC_ERROR_CODES.PARSE_ERROR, "Parse error"));
    return;
  }

  // Notification: JSON-RPC object without an `id` member.
  if (isPlainObject(parsed) && !("id" in parsed)) {
    if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      sendJson(
        400,
        makeJsonRpcError(null, JSONRPC_ERROR_CODES.INVALID_REQUEST, "Body must be a single JSON-RPC request or notification object")
      );
      return;
    }
    const requestedVersion = getHeaderSingle(req, MCP_PROTOCOL_VERSION_HEADER) ?? "";
    if (!(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)) {
      const rej = unsupportedProtocolRejection(requestedVersion);
      sendJson(httpStatusForErrorCode(rej.code), makeJsonRpcError(null, rej.code, rej.message, rej.data));
      return;
    }
    res.writeHead(202);
    res.end();
    return;
  }

  if (
    !isPlainObject(parsed) ||
    parsed.jsonrpc !== "2.0" ||
    typeof parsed.method !== "string" ||
    !isValidJsonRpcId(parsed.id)
  ) {
    sendJson(
      400,
      makeJsonRpcError(null, JSONRPC_ERROR_CODES.INVALID_REQUEST, "Body must be a single JSON-RPC request or notification object")
    );
    return;
  }

  const requestId = parsed.id;
  const duplicated = findDuplicatedRoutingHeader(req.rawHeaders);
  if (duplicated) {
    sendJson(
      400,
      makeJsonRpcError(requestId, JSONRPC_ERROR_CODES.HEADER_MISMATCH, `${duplicated} header appears more than once`)
    );
    return;
  }

  const verdict = classifyInboundHttpRequest(req, parsed);
  if ("code" in verdict) {
    sendJson(httpStatusForErrorCode(verdict.code), makeJsonRpcError(requestId, verdict.code, verdict.message, verdict.data));
    return;
  }

  if (MODERN_REMOVED_METHODS.has(parsed.method)) {
    sendJson(404, makeJsonRpcError(requestId, JSONRPC_ERROR_CODES.METHOD_NOT_FOUND, "Method not found"));
    return;
  }

  const mcpServer = createServer();
  const transport = new SingleExchangeTransport();
  try {
    await mcpServer.connect(transport);
    const reply = (await transport.dispatch(parsed as unknown as JSONRPCMessage)) as Record<string, unknown>;
    if ("error" in reply && isPlainObject(reply.error)) {
      const code = typeof reply.error.code === "number" ? reply.error.code : JSONRPC_ERROR_CODES.INTERNAL_ERROR;
      sendJson(httpStatusForErrorCode(code), reply);
      return;
    }
    if ("result" in reply && isPlainObject(reply.result)) {
      const shaped = shapeModernResult(parsed.method, reply.result, meta.serverInfo);
      sendJson(200, { ...reply, result: shaped });
      return;
    }
    sendJson(200, reply);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(200, makeJsonRpcError(requestId, JSONRPC_ERROR_CODES.INTERNAL_ERROR, message));
  } finally {
    await transport.close().catch(() => {});
    await mcpServer.close().catch(() => {});
  }
}

/**
 * Wrap a stream-based MCP `Transport` (such as `StdioServerTransport`) so requests
 * speaking protocol `2026-07-28` receive shaped `2026-07-28` results while legacy
 * sessions remain byte-identical.
 */
export function wrapTransportWithModernProtocol<T extends Transport>(
  transport: T,
  meta: ModernServerMetadata
): T {
  const inFlightMethods = new Map<unknown, { method: string; modern: boolean }>();
  let sessionNegotiatedModern = false;

  const trackInbound = (msg: unknown) => {
    if (isPlainObject(msg) && typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
      const isDiscover = msg.method === "server/discover";
      const reqMeta = isPlainObject(msg.params) && isPlainObject(msg.params._meta) ? msg.params._meta : undefined;
      const reqVersion = reqMeta ? reqMeta[PROTOCOL_VERSION_META_KEY] : undefined;
      if (isDiscover || (typeof reqVersion === "string" && (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(reqVersion))) {
        sessionNegotiatedModern = true;
      } else if (msg.method === "initialize") {
        sessionNegotiatedModern = false;
      }
      const modern =
        isDiscover ||
        sessionNegotiatedModern ||
        (typeof reqVersion === "string" && (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(reqVersion));
      inFlightMethods.set(msg.id, { method: msg.method, modern });
    }
  };

  const prevDesc = Object.getOwnPropertyDescriptor(transport, "onmessage");
  let storedHandler = transport.onmessage;

  Object.defineProperty(transport, "onmessage", {
    get() {
      return prevDesc?.get ? prevDesc.get.call(transport) : storedHandler;
    },
    set(handler: ((msg: any, extra?: any) => void) | undefined) {
      if (!handler) {
        if (prevDesc?.set) {
          prevDesc.set.call(transport, undefined);
        } else {
          storedHandler = undefined;
        }
        return;
      }
      const wrapped = (msg: any, extra?: any) => {
        trackInbound(msg);
        return handler(msg, extra);
      };
      if (prevDesc?.set) {
        prevDesc.set.call(transport, wrapped);
      } else {
        storedHandler = wrapped;
      }
    },
    configurable: true,
    enumerable: true,
  });

  if (storedHandler) {
    transport.onmessage = storedHandler;
  }

  const origSend = transport.send.bind(transport);
  transport.send = async (msg: any, options?: any): Promise<void> => {
    if (isPlainObject(msg) && msg.id !== undefined && inFlightMethods.has(msg.id)) {
      const tracked = inFlightMethods.get(msg.id)!;
      inFlightMethods.delete(msg.id);
      if (tracked.modern && "result" in msg && isPlainObject(msg.result)) {
        const shaped = shapeModernResult(tracked.method, msg.result, meta.serverInfo);
        return origSend({ ...msg, result: shaped } as JSONRPCMessage, options);
      }
    }
    return origSend(msg, options);
  };

  return transport;
}
