import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { readJsonBody, wrapTransportWithLogging } from "../src/callLog.js";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  decodeHeaderValue,
  handleModernHttpPost,
  JSONRPC_ERROR_CODES,
  MODERN_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION_META_KEY,
  registerDiscoverHandler,
  SERVER_INFO_META_KEY,
  shapeModernResult,
  shouldHandleModernHttp,
  wrapTransportWithModernProtocol,
} from "../src/modernProtocol.js";

const root = fileURLToPath(new URL("../", import.meta.url));

const TEST_SERVER_INFO = {
  name: "x-scraper-test",
  version: "1.0.0+test",
};

function createTestMcpServer(
  capabilities?: ServerCapabilities,
  additionalCapabilities?: ServerCapabilities
): McpServer {
  const server = new McpServer(TEST_SERVER_INFO);
  server.tool(
    "echo",
    "Echo text",
    { text: z.string() },
    async ({ text }) => ({
      content: [{ type: "text" as const, text }],
    })
  );
  if (additionalCapabilities) server.server.registerCapabilities(additionalCapabilities);
  registerDiscoverHandler(server, { serverInfo: TEST_SERVER_INFO, capabilities });
  return server;
}

function getServerCapabilities(server: McpServer): ServerCapabilities {
  return (server.server as unknown as { getCapabilities: () => ServerCapabilities }).getCapabilities();
}

function postRaw(
  port: number,
  body: string,
  headers: Record<string, string | string[]>
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body).toString(),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

test("static tool catalog disables list-change notifications by default", () => {
  const server = createTestMcpServer(undefined, { resources: { subscribe: true } });
  const capabilities = getServerCapabilities(server);
  assert.equal(capabilities.tools?.listChanged, false);
  assert.equal(capabilities.resources?.subscribe, true);
});

test("unrelated capability overrides preserve the static tool notification default", () => {
  const server = createTestMcpServer({ prompts: { listChanged: true } }, { resources: { subscribe: true } });
  const capabilities = getServerCapabilities(server);
  assert.equal(capabilities.tools?.listChanged, false);
  assert.equal(capabilities.prompts?.listChanged, true);
  assert.equal(capabilities.resources?.subscribe, true);
});

test("explicit tools.listChanged override can enable subscriptions when supported", () => {
  const server = createTestMcpServer({ tools: { listChanged: true } });
  assert.equal(getServerCapabilities(server).tools?.listChanged, true);
});

test("decodeHeaderValue handles plain strings and base64 sentinels", () => {
  assert.equal(decodeHeaderValue(undefined), undefined);
  assert.equal(decodeHeaderValue("read_tweet"), "read_tweet");
  const encoded = `=?base64?${Buffer.from("日本語/ツール", "utf8").toString("base64")}?=`;
  assert.equal(decodeHeaderValue(encoded), "日本語/ツール");
  assert.equal(decodeHeaderValue("=?base64?!!!invalid!!!?="), undefined);
});

test("shapeModernResult adds required 2026-07-28 envelope fields", () => {
  const listShaped = shapeModernResult("tools/list", { tools: [] }, TEST_SERVER_INFO);
  assert.equal(listShaped.resultType, "complete");
  assert.equal(listShaped.ttlMs, 0);
  assert.equal(listShaped.cacheScope, "private");
  assert.deepEqual((listShaped._meta as Record<string, unknown>)[SERVER_INFO_META_KEY], TEST_SERVER_INFO);

  const callShaped = shapeModernResult("tools/call", { content: [{ type: "text", text: "ok" }] }, TEST_SERVER_INFO);
  assert.equal(callShaped.resultType, "complete");
  assert.equal("ttlMs" in callShaped, false);
  assert.equal("cacheScope" in callShaped, false);
  assert.deepEqual((callShaped._meta as Record<string, unknown>)[SERVER_INFO_META_KEY], TEST_SERVER_INFO);
});

test("handleModernHttpPost supports server/discover, tools/list, tools/call, and strict error mapping", async (t) => {
  const httpServer = createHttpServer(async (req, res) => {
    const { raw, parsed } = await readJsonBody(req);
    assert.equal(shouldHandleModernHttp(req, parsed), true);
    await handleModernHttpPost(req, res, raw, parsed, () => createTestMcpServer({ tools: { listChanged: false } }), {
      serverInfo: TEST_SERVER_INFO,
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => httpServer.close(() => resolve())));
  const address = httpServer.address();
  assert(address && typeof address === "object");
  const port = address.port;

  const baseMeta = {
    [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
    [CLIENT_CAPABILITIES_META_KEY]: {},
    [CLIENT_INFO_META_KEY]: { name: "test-client", version: "1.0.0" },
  };

  // 1. server/discover
  const discoverRes = await postRaw(
    port,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: baseMeta } }),
    {
      Accept: "application/json, text/event-stream",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    }
  );
  assert.equal(discoverRes.status, 200);
  const discoverJson = JSON.parse(discoverRes.body);
  assert.deepEqual(discoverJson.result.supportedVersions, [...MODERN_PROTOCOL_VERSIONS]);
  assert.equal(discoverJson.result.resultType, "complete");
  assert.equal(discoverJson.result.ttlMs, 0);
  assert.equal(discoverJson.result.cacheScope, "private");
  assert.ok(discoverJson.result.capabilities.tools);
  assert.equal(discoverJson.result.capabilities.tools.listChanged, false);
  assert.deepEqual(discoverJson.result._meta[SERVER_INFO_META_KEY], TEST_SERVER_INFO);

  // 2. tools/list
  const listRes = await postRaw(
    port,
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: baseMeta } }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    }
  );
  assert.equal(listRes.status, 200);
  const listJson = JSON.parse(listRes.body);
  assert.equal(listJson.result.tools[0].name, "echo");
  assert.equal(listJson.result.resultType, "complete");
  assert.equal(listJson.result.ttlMs, 0);
  assert.equal(listJson.result.cacheScope, "private");

  // 3. tools/call with base64 Mcp-Name header
  const callRes = await postRaw(
    port,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hello" }, _meta: baseMeta },
    }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": `=?base64?${Buffer.from("echo", "utf8").toString("base64")}?=`,
    }
  );
  assert.equal(callRes.status, 200);
  const callJson = JSON.parse(callRes.body);
  assert.equal(callJson.result.content[0].text, "hello");
  assert.equal(callJson.result.resultType, "complete");
  assert.deepEqual(callJson.result._meta[SERVER_INFO_META_KEY], TEST_SERVER_INFO);

  // 4. Header mismatch (-32020 -> HTTP 400)
  const mismatchRes = await postRaw(
    port,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hello" }, _meta: baseMeta },
    }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "wrong_tool",
    }
  );
  assert.equal(mismatchRes.status, 400);
  assert.equal(JSON.parse(mismatchRes.body).error.code, JSONRPC_ERROR_CODES.HEADER_MISMATCH);

  // 5. Unsupported modern protocol version (-32022 -> HTTP 400)
  const unsupportedRes = await postRaw(
    port,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "server/discover",
      params: {
        _meta: {
          ...baseMeta,
          [PROTOCOL_VERSION_META_KEY]: "2026-09-99",
        },
      },
    }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-09-99",
      "Mcp-Method": "server/discover",
    }
  );
  assert.equal(unsupportedRes.status, 400);
  const unsupportedJson = JSON.parse(unsupportedRes.body);
  assert.equal(unsupportedJson.error.code, JSONRPC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION);
  assert.deepEqual(unsupportedJson.error.data, {
    supported: [...MODERN_PROTOCOL_VERSIONS],
    requested: "2026-09-99",
  });

  // 6. Removed method in 2026-07-28 (-32601 -> HTTP 404)
  const removedRes = await postRaw(
    port,
    JSON.stringify({ jsonrpc: "2.0", id: 6, method: "initialize", params: { _meta: baseMeta } }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "initialize",
    }
  );
  assert.equal(removedRes.status, 404);
  assert.equal(JSON.parse(removedRes.body).error.code, JSONRPC_ERROR_CODES.METHOD_NOT_FOUND);

  // 7. Missing _meta (-32602 -> HTTP 400)
  const missingMetaRes = await postRaw(
    port,
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: "server/discover", params: {} }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    }
  );
  assert.equal(missingMetaRes.status, 400);
  assert.equal(JSON.parse(missingMetaRes.body).error.code, JSONRPC_ERROR_CODES.INVALID_PARAMS);

  // 8. Notification POST -> 202
  const notifRes = await postRaw(
    port,
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
    {
      Accept: "application/json",
      "Mcp-Protocol-Version": "2026-07-28",
    }
  );
  assert.equal(notifRes.status, 202);

  // 9. Missing Accept application/json -> 406
  const notAcceptable = await postRaw(
    port,
    JSON.stringify({ jsonrpc: "2.0", id: 8, method: "server/discover", params: { _meta: baseMeta } }),
    {
      Accept: "text/plain",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    }
  );
  assert.equal(notAcceptable.status, 406);
});

test("wrapTransportWithModernProtocol chains cleanly with wrapTransportWithLogging", async () => {
  const sent: JSONRPCMessage[] = [];
  const rawTransport: Transport = {
    async start() {},
    async close() {},
    async send(msg) {
      sent.push(msg);
    },
  };

  const logged = wrapTransportWithLogging(rawTransport, { clientName: "test-stdio" });
  const wrapped = wrapTransportWithModernProtocol(logged, { serverInfo: TEST_SERVER_INFO });
  const mcpServer = createTestMcpServer();
  await mcpServer.connect(wrapped);

  wrapped.onmessage?.({
    jsonrpc: "2.0",
    id: 1,
    method: "server/discover",
    params: {
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
        [CLIENT_CAPABILITIES_META_KEY]: {},
      },
    },
  } as any);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 1);
  const reply = sent[0] as any;
  assert.equal(reply.id, 1);
  assert.equal(reply.result.resultType, "complete");
  assert.deepEqual(reply.result.supportedVersions, [...MODERN_PROTOCOL_VERSIONS]);
  assert.deepEqual(reply.result._meta[SERVER_INFO_META_KEY], TEST_SERVER_INFO);

  // Subsequent tools/list in the same modern session also gets shaped
  wrapped.onmessage?.({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
        [CLIENT_CAPABILITIES_META_KEY]: {},
      },
    },
  } as any);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 2);
  const listReply = sent[1] as any;
  assert.equal(listReply.result.resultType, "complete");
  assert.equal(listReply.result.ttlMs, 0);
  assert.equal(listReply.result.cacheScope, "private");
  await mcpServer.close();
});

test("built HTTP server handles both 2026-07-28 and legacy 2025-11-25 requests", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x-mcp-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Pick a free port
  const probe = createHttpServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as any).port as number;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const child = spawn(
    process.execPath,
    [join(root, "dist", "index.js"), "--transport", "streamable-http", "--host", "127.0.0.1", "--port", String(port)],
    {
      env: {
        PATH: process.env.PATH!,
        X_SCRAPER_CACHE_DB: join(dir, "responses.sqlite3"),
        MCP_LOG_QUIET: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  t.after(() => {
    child.kill("SIGTERM");
  });

  // Wait for server startup
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for HTTP server")), 10_000);
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.includes(`listening on http://127.0.0.1:${port}/mcp`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}: ${stderr}`));
    });
  });

  // Modern 2026-07-28 server/discover
  const discoverRes = await postRaw(
    port,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
    {
      Accept: "application/json, text/event-stream",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    }
  );
  assert.equal(discoverRes.status, 200);
  const discoverJson = JSON.parse(discoverRes.body);
  assert.deepEqual(discoverJson.result.supportedVersions, ["2026-07-28"]);
  assert.equal(discoverJson.result.resultType, "complete");
  assert.equal(discoverJson.result.capabilities.tools.listChanged, false);
  assert.match(discoverJson.result._meta[SERVER_INFO_META_KEY].version, /^1\.0\.0\+local\./);

  // Legacy 2025-11-25 initialize still works via StreamableHTTPServerTransport
  const legacyRes = await postRaw(
    port,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy-client", version: "1.0.0" },
      },
    }),
    {
      Accept: "application/json, text/event-stream",
    }
  );
  assert.equal(legacyRes.status, 200);
  assert.match(legacyRes.body, /"protocolVersion":"2025-11-25"/);
  const legacyData = legacyRes.body.split(/\r?\n/).find((line) => line.startsWith("data:"));
  assert.ok(legacyData);
  const legacyJson = JSON.parse(legacyData.slice(5).trim());
  assert.equal(legacyJson.result.capabilities.tools.listChanged, false);
});
