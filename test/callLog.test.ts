import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  attachResponseCapture,
  describeMessage,
  getClientIp,
  readJsonBody,
  scanResponses,
  scanResponsesDetailed,
  sanitizeErrorMessage,
  wrapTransportWithLogging,
} from "../src/callLog.js";

test("describeMessage: extracts method, tool name, and arg keys without values", () => {
  const req = {
    jsonrpc: "2.0",
    id: 123,
    method: "tools/call",
    params: {
      name: "read_tweet",
      arguments: {
        url: "https://x.com/user/status/123",
        refresh: true,
        apiKey: "SUPER_SECRET_TOKEN",
      },
    },
  };

  const info = describeMessage(req);
  assert.equal(info.method, "tools/call");
  assert.equal(info.id, 123);
  assert.equal(info.tool, "read_tweet");
  assert.deepEqual(info.arg_keys, ["apiKey", "refresh", "url"]);
  assert.equal(JSON.stringify(info).includes("SUPER_SECRET_TOKEN"), false);
  assert.equal(JSON.stringify(info).includes("https://x.com"), false);
});

test("describeMessage: handles notifications, missing params, and invalid input", () => {
  assert.deepEqual(describeMessage(null), { method: "?" });
  assert.deepEqual(describeMessage("invalid"), { method: "?" });

  const notif = describeMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif.method, "notifications/initialized");
  assert.equal(notif.id, null);
  assert.equal(notif.tool, undefined);

  const emptyCall = describeMessage({ jsonrpc: "2.0", id: 1, method: "tools/call" });
  assert.equal(emptyCall.tool, undefined);
  assert.equal(emptyCall.arg_keys, undefined);
});

test("scanResponses: scans JSON and SSE outputs for success, tool_error, and rpc_error", () => {
  const wanted = new Set([1, 2, 3, 4]);

  const sseData = [
    `event: message`,
    `data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05"}}`,
    ``,
    `event: message`,
    `data: {"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"error"}]}}`,
    ``,
    `event: message`,
    `data: {"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"Method not found"}}`,
    ``,
    `event: message`,
    `data: {"jsonrpc":"2.0","id":99,"result":{"ignored":true}}`,
  ].join("\n");

  const outcomes = scanResponses(sseData, wanted);
  assert.equal(outcomes.get(1), "ok");
  assert.equal(outcomes.get(2), "tool_error");
  assert.equal(outcomes.get(3), "rpc_error");
  assert.equal(outcomes.has(99), false);

  // Plain JSON
  const plainJson = JSON.stringify({ jsonrpc: "2.0", id: 4, result: { ok: true } });
  const plainOutcomes = scanResponses(plainJson, wanted);
  assert.equal(plainOutcomes.get(4), "ok");

  // Truncated SSE response (e.g. large base64 payload truncated)
  const truncatedSse = `event: message\ndata: {"jsonrpc":"2.0","id":"large-1","result":{"content":[{"type":"image","data":"iVBORw0KGgoAAAANSUhEUgAA... truncated payload`;
  const truncatedOutcomes = scanResponses(truncatedSse, new Set(["large-1"]));
  assert.equal(truncatedOutcomes.get("large-1"), "ok");

  // Truncated tool_error
  const truncatedErr = `data: {"jsonrpc":"2.0","id":"err-1","result":{"isError":true,"content":[{"type":"text","text":"error occurred...`;
  const errOutcomes = scanResponses(truncatedErr, new Set(["err-1"]));
  assert.equal(errOutcomes.get("err-1"), "tool_error");
});

test("readJsonBody and attachResponseCapture: captures streams accurately", async () => {
  const server = http.createServer(async (req, res) => {
    const { parsed } = await readJsonBody(req);
    const capture = attachResponseCapture(res);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.write(JSON.stringify({ received: parsed }));
    res.end();

    assert.equal(capture.getCapturedText().includes("received"), true);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;

  const resp = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  });
  const body = (await resp.json()) as any;
  assert.deepEqual(body.received, { hello: "world" });

  server.close();
});

test("getClientIp: prefers X-Forwarded-For over socket remoteAddress", () => {
  const req1 = {
    headers: { "x-forwarded-for": "203.0.113.195, 70.41.3.18" },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as http.IncomingMessage;
  assert.equal(getClientIp(req1), "203.0.113.195");

  const req2 = {
    headers: {},
    socket: { remoteAddress: "192.168.1.10" },
  } as unknown as http.IncomingMessage;
  assert.equal(getClientIp(req2), "192.168.1.10");

  const req3 = {
    headers: {},
    socket: {},
  } as unknown as http.IncomingMessage;
  assert.equal(getClientIp(req3), "?");
});

test("HTTP transport: handles HEAD /mcp probe and logs POST requests to stderr", async () => {
  const { spawn } = await import("node:child_process");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");

  const root = fileURLToPath(new URL("../", import.meta.url));
  const port = 18780 + Math.floor(Math.random() * 500);

  const proc = spawn(process.execPath, [join(root, "dist/index.js"), "--transport", "streamable-http", "--port", String(port)], {
    env: { ...process.env, MCP_LOG_QUIET: "0" },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const stderrChunks: string[] = [];
  proc.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

  // Wait for server to listen
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timeout waiting for server startup")), 5000);
    const check = () => {
      if (stderrChunks.some((c) => c.includes("listening on http://"))) {
        clearTimeout(timer);
        resolve();
      } else {
        setTimeout(check, 50);
      }
    };
    check();
  });

  try {
    // 1. HEAD probe
    const headResp = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "HEAD" });
    assert.equal(headResp.status, 200);

    // 2. POST initialize
    const initPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    };
    const postResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(initPayload),
    });
    assert.equal(postResp.status, 200);

    // Wait for log line
    await new Promise((r) => setTimeout(r, 100));
    const allStderr = stderrChunks.join("");
    assert.match(allStderr, /mcp_call .*"method":\s*"initialize"/);
    assert.match(allStderr, /"outcome":\s*"ok"/);
  } finally {
    proc.kill();
  }
});

test("HTTP transport: MCP_LOG_QUIET=1 suppresses routine initialize but logs tools/call", async () => {
  const { spawn } = await import("node:child_process");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");

  const root = fileURLToPath(new URL("../", import.meta.url));
  const port = 18780 + Math.floor(Math.random() * 500);

  const proc = spawn(process.execPath, [join(root, "dist/index.js"), "--transport", "streamable-http", "--port", String(port)], {
    env: { ...process.env, MCP_LOG_QUIET: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const stderrChunks: string[] = [];
  proc.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timeout waiting for server startup")), 5000);
    const check = () => {
      if (stderrChunks.some((c) => c.includes("listening on http://"))) {
        clearTimeout(timer);
        resolve();
      } else {
        setTimeout(check, 50);
      }
    };
    check();
  });

  try {
    // POST initialize
    const initPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    };
    const postResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(initPayload),
    });
    assert.equal(postResp.status, 200);

    // Wait and verify initialize was NOT logged
    await new Promise((r) => setTimeout(r, 100));
    let allStderr = stderrChunks.join("");
    assert.doesNotMatch(allStderr, /mcp_call .*"method":\s*"initialize"/);

    // POST tools/call
    const callPayload = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_tweet", arguments: { url: "invalid" } },
    };
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(callPayload),
    });

    await new Promise((r) => setTimeout(r, 100));
    allStderr = stderrChunks.join("");
    assert.match(allStderr, /mcp_call .*"method":\s*"tools\/call"/);
    assert.match(allStderr, /"tool":\s*"read_tweet"/);
    assert.match(allStderr, /"error":\s*".*Could not parse/);
  } finally {
    proc.kill();
  }
});

test("sanitizeErrorMessage: redacts tokens and limits length", () => {
  assert.equal(sanitizeErrorMessage("Error: Authorization: Bearer abc123456789xyz failed"), "Error: Authorization: [REDACTED] failed");
  assert.equal(sanitizeErrorMessage("Failed with api_key=secret_123456789 on server"), "Failed with [REDACTED] on server");
  assert.equal(sanitizeErrorMessage("First line\nSecond line\nThird line"), "First line");
  assert.equal(sanitizeErrorMessage(""), "Unknown error");
});

test("scanResponsesDetailed: extracts error messages and cache hit/miss", () => {
  const sseData = [
    `data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Tweet text (saved response)"}]}}`,
    ``,
    `data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"Tweet text (upstream response)"}]}}`,
    ``,
    `data: {"jsonrpc":"2.0","id":3,"result":{"isError":true,"content":[{"type":"text","text":"FxTwitter API error: Not Found (code 404)"}]}}`,
    ``,
    `data: {"jsonrpc":"2.0","id":4,"error":{"code":-32602,"message":"Invalid params"}}`,
  ].join("\n");

  const detailed = scanResponsesDetailed(sseData, new Set([1, 2, 3, 4]));
  assert.deepEqual(detailed.get(1), { outcome: "ok", cache: "hit" });
  assert.deepEqual(detailed.get(2), { outcome: "ok", cache: "miss" });
  assert.deepEqual(detailed.get(3), { outcome: "tool_error", error: "FxTwitter API error: Not Found (code 404)" });
  assert.deepEqual(detailed.get(4), { outcome: "rpc_error", error: "Invalid params" });
});

test("wrapTransportWithLogging: logs stdio requests with outcome, ms, and error", async () => {
  const stderrLogs: string[] = [];
  const origConsoleError = console.error;
  console.error = (msg: unknown) => {
    if (typeof msg === "string" && msg.startsWith("mcp_call ")) {
      stderrLogs.push(msg);
    }
  };

  try {
    let messageHandler: ((msg: unknown) => void) | undefined;
    const sentMessages: unknown[] = [];
    const mockTransport = {
      set onmessage(fn: ((msg: unknown) => void) | undefined) {
        messageHandler = fn;
      },
      get onmessage() {
        return messageHandler;
      },
      send: async (msg: unknown) => {
        sentMessages.push(msg);
      },
      start: async () => {},
      close: async () => {},
    };

    const wrapped = wrapTransportWithLogging(mockTransport as any, { clientName: "stdio-test" });
    wrapped.onmessage = () => {};

    // 1. Send tool call
    wrapped.onmessage!({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: { name: "read_tweet", arguments: { url: "123" } },
    });

    // 2. Mock success response
    await wrapped.send({
      jsonrpc: "2.0",
      id: 101,
      result: {
        content: [{ type: "text", text: "Tweet content (saved response)" }],
      },
    });

    assert.equal(stderrLogs.length, 1);
    assert.match(stderrLogs[0], /"tool":"read_tweet"/);
    assert.match(stderrLogs[0], /"outcome":"ok"/);
    assert.match(stderrLogs[0], /"cache":"hit"/);
    assert.match(stderrLogs[0], /"transport":"stdio"/);
    assert.match(stderrLogs[0], /"client":"stdio-test"/);

    // 3. Send failing tool call
    wrapped.onmessage!({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: { name: "read_tweet", arguments: { url: "invalid" } },
    });

    await wrapped.send({
      jsonrpc: "2.0",
      id: 102,
      result: {
        isError: true,
        content: [{ type: "text", text: "Could not parse tweet URL or ID: invalid" }],
      },
    });

    assert.equal(stderrLogs.length, 2);
    assert.match(stderrLogs[1], /"outcome":"tool_error"/);
    assert.match(stderrLogs[1], /"error":"Could not parse tweet URL or ID: invalid"/);
  } finally {
    console.error = origConsoleError;
  }
});
