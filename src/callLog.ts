import type { IncomingMessage, ServerResponse } from "node:http";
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

/**
 * Scans captured JSON or SSE response text to map JSON-RPC id -> outcome ('ok' | 'tool_error' | 'rpc_error').
 */
export function scanResponses(text: string, wantedIds: Set<unknown>): Map<unknown, string> {
  const out = new Map<unknown, string>();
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
          out.set(item.id, "rpc_error");
        } else if (item.result && typeof item.result === "object" && (item.result as Record<string, unknown>).isError) {
          out.set(item.id, "tool_error");
        } else {
          out.set(item.id, "ok");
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
            out.set(id, "rpc_error");
          } else if (/"isError"\s*:\s*true/.test(chunk)) {
            out.set(id, "tool_error");
          } else if (/"result"\s*:/.test(chunk)) {
            out.set(id, "ok");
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
        out.set(id, "rpc_error");
      } else if (/"isError"\s*:\s*true/.test(text)) {
        out.set(id, "tool_error");
      } else if (/"result"\s*:/.test(text)) {
        out.set(id, "ok");
      }
    }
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
