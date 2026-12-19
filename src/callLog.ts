import type { IncomingMessage, ServerResponse } from "node:http";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { performance } from "node:perf_hooks";

export const MAX_BODY = 4 * 1024 * 1024;
export const MAX_RESP_SCAN = 8 * 1024 * 1024;
export const WEBMUX_CORRELATION_META_KEY = "webmux.moukaeritai.work/correlation_id";

const CORRELATION_ID_PATTERN = /^[0-9a-f]{32}$/;

export interface CallInfo {
  method: string;
  id?: unknown;
  tool?: string;
  arg_keys?: string[];
  correlation_id?: string;
  [key: string]: unknown;
}

/**
 * Extracts high-level metadata from a JSON-RPC request without exposing parameter values.
 * Only argument key names are extracted for tools/call.
 */
export function describeMessage(msg: unknown): CallInfo {
  if (!msg || typeof msg !== "object") {
    return { method: "?" };
  }
  const obj = msg as Record<string, unknown>;
  const info: CallInfo = {
    method: typeof obj.method === "string" ? obj.method : "response",
    id: obj.id ?? null,
  };
  const params = obj.params as Record<string, unknown> | undefined;
  if (obj.method === "tools/call" && params && typeof params === "object") {
    const meta = params._meta as Record<string, unknown> | undefined;
    const correlationID = meta?.[WEBMUX_CORRELATION_META_KEY];
    if (typeof correlationID === "string" && CORRELATION_ID_PATTERN.test(correlationID)) {
      info.correlation_id = correlationID;
    }
    if (typeof params.name === "string") {
      info.tool = params.name;
    }
    const args = params.arguments;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      info.arg_keys = Object.keys(args).sort();
    } else {
      info.arg_keys = [];
    }
  }
  return info;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface ResponseOutcome {
  outcome: "ok" | "tool_error" | "rpc_error";
  error_code?: string | number;
  error_reason?: string;
  cache?: "hit" | "miss";
}

type SafeErrorFields = Pick<ResponseOutcome, "error_code" | "error_reason">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SAFE_ERROR_CODE_NUMBERS = new Set([
  -32700,
  -32600,
  -32601,
  -32602,
  -32603,
  -32020,
  -32021,
  -32022,
]);

const SAFE_ERROR_CODE_STRINGS = new Set([
  "rpc_error",
  "tool_error",
  "http_error",
  "rate_limited",
  "profile_unavailable",
  "invalid_tweet_url",
  "upstream_http_error",
  "upstream_timeout",
  "upstream_transport_error",
]);

const SAFE_ERROR_REASONS = new Set([
  "rpc_error",
  "unclassified",
  "truncated_payload",
  "cooldown_active",
  "upstream_500",
  "invalid_target",
  "http_status",
  "deadline_exceeded",
  "request_failed",
]);

function safeErrorCode(value: unknown): string | number | undefined {
  if (typeof value === "number" && SAFE_ERROR_CODE_NUMBERS.has(value)) return value;
  if (typeof value === "string" && SAFE_ERROR_CODE_STRINGS.has(value)) return value;
  return undefined;
}

function safeErrorToken(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_REASONS.has(value) ? value : undefined;
}

function safeErrorFields(source: unknown, fallbackCode: string, fallbackReason: string): SafeErrorFields {
  const candidates: Record<string, unknown>[] = [];
  const add = (value: unknown) => {
    if (isRecord(value) && !candidates.includes(value)) candidates.push(value);
  };
  add(source);
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    for (const key of ["data", "structuredContent", "_meta", "meta", "error", "searxng.moukaeritai.work/error"]) {
      add(candidate[key]);
    }
  }

  let errorCode: string | number = fallbackCode;
  let errorReason = fallbackReason;
  for (const candidate of candidates) {
    const code = safeErrorCode(candidate.code);
    const reason = safeErrorToken(candidate.reason);
    if (code !== undefined) errorCode = code;
    if (reason !== undefined) errorReason = reason;
  }
  return { error_code: errorCode, error_reason: errorReason };
}

/**
 * Returns a non-sensitive placeholder instead of logging free-form error text.
 */
export function sanitizeErrorMessage(text: unknown, _maxChars = 160): string {
  if (typeof text !== "string" || !text.trim()) return "Unknown error";
  return "Error details omitted";
}

/**
 * Scans captured JSON or SSE response text to map JSON-RPC id -> detailed outcome with error summary and cache status.
 */
export function scanResponsesDetailed(
  text: string,
  wantedIds: Set<unknown>
): Map<unknown, ResponseOutcome> {
  const out = new Map<unknown, ResponseOutcome>();
  if (!text || wantedIds.size === 0) return out;

  const chunks: string[] = [];
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    chunks.push(text);
  } else {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        chunks.push(line.slice(5).trim());
      }
    }
  }

  for (const chunk of chunks) {
    if (!chunk) continue;
    try {
      const parsed = JSON.parse(chunk);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object" || !wantedIds.has(item.id)) continue;
        if ("error" in item) {
          out.set(item.id, { outcome: "rpc_error", ...safeErrorFields(item.error, "rpc_error", "rpc_error") });
        } else if (item.result && typeof item.result === "object" && (item.result as Record<string, unknown>).isError) {
          out.set(item.id, { outcome: "tool_error", ...safeErrorFields(item.result, "tool_error", "unclassified") });
        } else {
          let cache: "hit" | "miss" | undefined;
          const firstText = (item.result as any)?.content?.find((c: any) => c.type === "text")?.text;
          if (typeof firstText === "string") {
            if (firstText.includes("(saved response)")) cache = "hit";
            else if (firstText.includes("(upstream response)")) cache = "miss";
          }
          out.set(item.id, { outcome: "ok", ...(cache ? { cache } : {}) });
        }
      }
    } catch {
      // Chunk may be truncated (e.g. large base64 payload exceeded MAX_RESP_SCAN or line was split).
      // Fallback: check remaining wantedIds against this chunk.
      for (const id of wantedIds) {
        if (out.has(id)) continue;
        const idPattern = typeof id === "number" ? `"id"\\s*:\\s*${id}\\b` : `"id"\\s*:\\s*"${escapeRegExp(String(id))}"`;
        const idRegex = new RegExp(idPattern);
        if (idRegex.test(chunk)) {
          if (/"error"\s*:/.test(chunk)) {
            out.set(id, { outcome: "rpc_error", error_code: "rpc_error", error_reason: "truncated_payload" });
          } else if (/"isError"\s*:\s*true/.test(chunk)) {
            out.set(id, { outcome: "tool_error", error_code: "tool_error", error_reason: "truncated_payload" });
          } else if (/"result"\s*:/.test(chunk)) {
            let cache: "hit" | "miss" | undefined;
            if (chunk.includes("(saved response)")) cache = "hit";
            else if (chunk.includes("(upstream response)")) cache = "miss";
            out.set(id, { outcome: "ok", ...(cache ? { cache } : {}) });
          }
        }
      }
    }
  }

  // Also check if any wantedId remains missing and is present anywhere in the full text
  for (const id of wantedIds) {
    if (out.has(id)) continue;
    const idPattern = typeof id === "number" ? `"id"\\s*:\\s*${id}\\b` : `"id"\\s*:\\s*"${escapeRegExp(String(id))}"`;
    const idRegex = new RegExp(idPattern);
    if (idRegex.test(text)) {
      if (/"error"\s*:/.test(text)) {
        out.set(id, { outcome: "rpc_error", error_code: "rpc_error", error_reason: "truncated_payload" });
      } else if (/"isError"\s*:\s*true/.test(text)) {
        out.set(id, { outcome: "tool_error", error_code: "tool_error", error_reason: "truncated_payload" });
      } else if (/"result"\s*:/.test(text)) {
        let cache: "hit" | "miss" | undefined;
        if (text.includes("(saved response)")) cache = "hit";
        else if (text.includes("(upstream response)")) cache = "miss";
        out.set(id, { outcome: "ok", ...(cache ? { cache } : {}) });
      }
    }
  }

  return out;
}

/**
 * Scans captured JSON or SSE response text to map JSON-RPC id -> outcome ('ok' | 'tool_error' | 'rpc_error').
 */
export function scanResponses(text: string, wantedIds: Set<unknown>): Map<unknown, string> {
  const detailed = scanResponsesDetailed(text, wantedIds);
  const out = new Map<unknown, string>();
  for (const [id, res] of detailed) {
    out.set(id, res.outcome);
  }
  return out;
}

/**
 * Reads the raw body from an IncomingMessage and attempts to parse it as JSON.
 */
export async function readJsonBody(req: IncomingMessage): Promise<{ raw: string; parsed: unknown }> {
  const chunks: Buffer[] = [];
  let totalLength = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    totalLength += buf.length;
    if (totalLength > MAX_BODY) break;
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown = undefined;
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
  }
  return { raw, parsed };
}

/**
 * Intercepts res.write and res.end to capture up to MAX_RESP_SCAN bytes of response data.
 */
export function attachResponseCapture(res: ServerResponse): { getCapturedText: () => string } {
  let captured = Buffer.alloc(0);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  (res as any).write = function (chunk: any, ...args: any[]): boolean {
    if (chunk && captured.length < MAX_RESP_SCAN) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_RESP_SCAN - captured.length;
      captured = Buffer.concat([captured, buf.subarray(0, remaining)]);
    }
    return origWrite(chunk, ...args);
  };

  (res as any).end = function (chunk?: any, ...args: any[]): ServerResponse {
    if (chunk && captured.length < MAX_RESP_SCAN) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_RESP_SCAN - captured.length;
      captured = Buffer.concat([captured, buf.subarray(0, remaining)]);
    }
    return origEnd(chunk, ...args);
  };

  return {
    getCapturedText: () => captured.toString("utf8"),
  };
}

/**
 * Resolves the client IP address from X-Forwarded-For or socket remote address.
 */
export function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "?";
}

/**
 * Wraps an MCP Server Transport (such as StdioServerTransport) with structured mcp_call logging to stderr.
 */
export function wrapTransportWithLogging<T extends Transport>(
  transport: T,
  options: { clientName?: string } = {}
): T {
  const client = options.clientName ?? "stdio";
  const inFlight = new Map<unknown, { start: number; info: CallInfo }>();

  let storedHandler: ((msg: any, extra?: any) => void) | undefined = transport.onmessage;

  Object.defineProperty(transport, "onmessage", {
    get() {
      return storedHandler;
    },
    set(handler: ((msg: any, extra?: any) => void) | undefined) {
      if (!handler) {
        storedHandler = undefined;
        return;
      }
      storedHandler = (msg: any, extra?: any) => {
        try {
          const info = describeMessage(msg);
          if (info.id !== null && info.id !== undefined) {
            inFlight.set(info.id, { start: performance.now(), info });
          } else if (info.method?.startsWith("notifications/")) {
            const isQuiet = process.env.MCP_LOG_QUIET === "1";
            if (!isQuiet) {
              console.error(
                `mcp_call ${JSON.stringify({ ...info, outcome: "accepted", transport: "stdio", client })}`
              );
            }
          }
        } catch {
          // ignore logging errors
        }
        return handler(msg, extra);
      };
    },
    configurable: true,
    enumerable: true,
  });

  const origSend = transport.send.bind(transport);
  transport.send = async (msg: any): Promise<void> => {
    try {
      const msgObj = msg as Record<string, unknown> | null;
      if (msgObj && typeof msgObj === "object" && msgObj.id !== undefined && inFlight.has(msgObj.id)) {
        const { start, info } = inFlight.get(msgObj.id)!;
        inFlight.delete(msgObj.id);
        const elapsedMs = Math.round(performance.now() - start);

        let outcome: "ok" | "tool_error" | "rpc_error" = "ok";
        let errorFields: SafeErrorFields | undefined;
        let cacheStatus: "hit" | "miss" | undefined;

        if ("error" in msgObj) {
          outcome = "rpc_error";
          const errObj = msgObj.error as Record<string, unknown> | undefined;
          errorFields = safeErrorFields(errObj, "rpc_error", "rpc_error");
        } else if (msgObj.result && typeof msgObj.result === "object") {
          const resultObj = msgObj.result as Record<string, unknown>;
          if (resultObj.isError) {
            outcome = "tool_error";
            errorFields = safeErrorFields(resultObj, "tool_error", "unclassified");
          } else {
            outcome = "ok";
            const content = resultObj.content as Array<Record<string, unknown>> | undefined;
            const firstText = content?.find((c) => c.type === "text")?.text;
            if (typeof firstText === "string") {
              if (firstText.includes("(saved response)")) cacheStatus = "hit";
              else if (firstText.includes("(upstream response)")) cacheStatus = "miss";
            }
          }
        }

        const isQuiet = process.env.MCP_LOG_QUIET === "1";
        const isToolCall = info.method === "tools/call";
        const isError = outcome !== "ok";
        if (!isQuiet || isToolCall || isError) {
          const logData: Record<string, unknown> = {
            ...info,
            outcome,
            transport: "stdio",
            ms: elapsedMs,
            client,
          };
          if (cacheStatus) logData.cache = cacheStatus;
          if (errorFields) Object.assign(logData, errorFields);
          console.error(`mcp_call ${JSON.stringify(logData)}`);
        }
      }
    } catch {
      // ignore logging errors
    }
    return origSend(msg);
  };

  return transport;
}
