import assert from "node:assert/strict";
import test from "node:test";

import { FxTwitterClient } from "../src/api.js";
import { SqliteCache } from "../src/cache.js";

function captureConsoleErrors(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  return { logs, restore: () => { console.error = original; } };
}

test("upstream HTTP errors log normalized status fields without endpoint or response text", async () => {
  const captured = captureConsoleErrors();
  const cache = new SqliteCache(":memory:");
  const fetchImpl = (async () => new Response("PRIVATE_RESPONSE_BODY", {
    status: 429,
    statusText: "PRIVATE_STATUS_TEXT",
  })) as typeof fetch;
  try {
    const client = new FxTwitterClient(cache, fetchImpl);
    await assert.rejects(client.fetchTweet("private_handle", "123456"));
  } finally {
    captured.restore();
    cache.close();
  }

  const logs = captured.logs.join("\n");
  assert.ok(/"backend":"fxtwitter"/.test(logs), "backend field missing");
  assert.ok(/"error_code":"upstream_http_error"/.test(logs), "normalized HTTP error code missing");
  assert.ok(/"error_reason":"http_status"/.test(logs), "normalized HTTP error reason missing");
  assert.ok(/"status":429/.test(logs), "HTTP status missing");
  assert.doesNotMatch(logs, /api\.fxtwitter\.com|private_handle|123456|PRIVATE_RESPONSE_BODY|PRIVATE_STATUS_TEXT/);
});

test("upstream transport errors log normalized fields without URL, query, body, or error text", async () => {
  const captured = captureConsoleErrors();
  const cache = new SqliteCache(":memory:");
  const fetchImpl = (async (input: RequestInfo | URL) => {
    throw new Error(`request failed for ${String(input)}?q=PRIVATE_QUERY PRIVATE_BODY SECRET_TOKEN`);
  }) as typeof fetch;
  try {
    const client = new FxTwitterClient(cache, fetchImpl);
    await assert.rejects(client.fetchTweet("private_handle", "789012"));
  } finally {
    captured.restore();
    cache.close();
  }

  const logs = captured.logs.join("\n");
  assert.ok(/"backend":"fxtwitter"/.test(logs), "backend field missing");
  assert.ok(/"error_code":"upstream_transport_error"/.test(logs), "normalized transport error code missing");
  assert.ok(/"error_reason":"request_failed"/.test(logs), "normalized transport error reason missing");
  assert.doesNotMatch(logs, /api\.fxtwitter\.com|private_handle|789012|PRIVATE_QUERY|PRIVATE_BODY|SECRET_TOKEN/);
});
