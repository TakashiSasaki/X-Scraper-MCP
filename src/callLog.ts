import type { IncomingMessage, ServerResponse } from "node:http";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { performance } from "node:perf_hooks";

export const MAX_BODY = 4 * 1024 * 1024;
export const MAX_RESP_SCAN = 8 * 1024 * 1024;

export interface CallInfo {
  method: string;
  id?: unknown;
  tool?: string;
  arg_keys?: string[];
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
  error?: string;
  cache?: "hit" | "miss";
}

/**
 * Sanitizes an error message for privacy-preserving logs:
 * - Takes the first line up to maxChars (default: 160).
 * - Strips potential sensitive patterns (tokens, auth headers, api keys).
 */
export function sanitizeErrorMessage(text: unknown, maxChars = 160): string {
  if (typeof text !== "string" || !text.trim()) return "Unknown error";
  const firstLine = text.split(/\r?\n/)[0].trim();
  const sanitized = firstLine
    .replace(/(?:bearer\s+[A-Za-z0-9._~+/-]{8,}|[a-z0-9_.-]*(?:token|key|password|secret|auth)[=:\s]+[A-Za-z0-9._~+/-]{8,})/gi, "[REDACTED]")
    .slice(0, maxChars)
    .trim();
  return sanitized || "Error";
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
          const errMsg = typeof item.error === "object" && typeof item.error?.message === "string"
            ? item.error.message
            : `RPC error ${item.error?.code ?? ""}`;
          out.set(item.id, { outcome: "rpc_error", error: sanitizeErrorMessage(errMsg) });
        } else if (item.result && typeof item.result === "object" && (item.result as Record<string, unknown>).isError) {
          const firstText = (item.result as any).content?.find((c: any) => c.type === "text")?.text;
          out.set(item.id, { outcome: "tool_error", error: sanitizeErrorMessage(firstText || "Tool execution failed") });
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
            out.set(id, { outcome: "rpc_error", error: "RPC error (truncated payload)" });
          } else if (/"isError"\s*:\s*true/.test(chunk)) {
            const matchText = chunk.match(/"text"\s*:\s*"([^"\\]{1,160})"/);
            out.set(id, { outcome: "tool_error", error: sanitizeErrorMessage(matchText ? matchText[1] : "Tool execution failed") });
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
        out.set(id, { outcome: "rpc_error", error: "RPC error" });
      } else if (/"isError"\s*:\s*true/.test(text)) {
        const matchText = text.match(/"text"\s*:\s*"([^"\\]{1,160})"/);
        out.set(id, { outcome: "tool_error", error: sanitizeErrorMessage(matchText ? matchText[1] : "Tool execution failed") });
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
        let error: string | undefined;
        let cacheStatus: "hit" | "miss" | undefined;

        if ("error" in msgObj) {
          outcome = "rpc_error";
          const errObj = msgObj.error as Record<string, unknown> | undefined;
          error = sanitizeErrorMessage(errObj?.message || `RPC error ${errObj?.code ?? ""}`);
        } else if (msgObj.result && typeof msgObj.result === "object") {
          const resultObj = msgObj.result as Record<string, unknown>;
          if (resultObj.isError) {
            outcome = "tool_error";
            const content = resultObj.content as Array<Record<string, unknown>> | undefined;
            const firstText = content?.find((c) => c.type === "text")?.text;
            error = sanitizeErrorMessage(firstText || "Tool execution failed");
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
          if (error) logData.error = error;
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
