import assert from "node:assert/strict";
import { test } from "node:test";
import { FxTwitterClient } from "../src/api.js";
import { SqliteCache } from "../src/cache.js";

const tweet = (id = "20", text = "hello") => ({ code: 200, message: "OK", tweet: { id, text, author: { name: "Alice", screen_name: "alice" } } });
const user = (name = "Alice") => ({ code: 200, message: "OK", user: { name, screen_name: "Alice" } });

test("tweet IDs are shared across handles; profile handles are case insensitive; refresh updates both", async (t) => {
  const cache = new SqliteCache(":memory:");
  t.after(() => cache.close());
  const calls: string[] = [];
  let revision = 1;
  const client = new FxTwitterClient(cache, async (url) => {
    calls.push(String(url));
    return Response.json(String(url).includes("/status/") ? tweet("20", `revision ${revision}`) : user(`Alice ${revision}`));
  });
  assert.equal((await client.fetchTweet("alice", "20")).cache.cached, false);
  assert.equal((await client.fetchTweet("i", "20")).cache.cached, true);
  await client.fetchUser("ALICE");
  assert.equal((await client.fetchUser("alice")).cache.cached, true);
  assert.equal(calls.length, 2);
  revision++;
  assert.equal((await client.fetchTweet("alice", "20", true)).tweet?.text, "revision 2");
  assert.equal((await client.fetchUser("alice", true)).user?.name, "Alice 2");
  assert.equal((await client.fetchTweet("i", "20")).tweet?.text, "revision 2");
  assert.equal(calls.length, 4);
});

test("HTTP errors, API errors, malformed JSON, and mismatched payloads are never cached", async (t) => {
  const cache = new SqliteCache(":memory:");
  t.after(() => cache.close());
  let calls = 0;
  const outcomes = [
    () => new Response("unavailable", { status: 503 }),
    () => Response.json({ code: 404, message: "not found", tweet: null }),
    () => new Response("{bad", { headers: { "content-type": "application/json" } }),
    () => Response.json(tweet("wrong-id")),
    () => Response.json(tweet()),
  ];
  const client = new FxTwitterClient(cache, async () => outcomes[calls++]());
  await assert.rejects(client.fetchTweet("alice", "20"), /503/);
  assert.equal((await client.fetchTweet("alice", "20")).code, 404);
  await assert.rejects(client.fetchTweet("alice", "20"), SyntaxError);
  await client.fetchTweet("alice", "20");
  assert.equal((await client.fetchTweet("alice", "20")).cache.cached, false);
  assert.equal((await client.fetchTweet("alice", "20")).cache.cached, true);
  assert.equal(calls, 5);
});

test("a failed API refresh preserves the previous good row without returning it as a fresh result", async (t) => {
  const cache = new SqliteCache(":memory:");
  t.after(() => cache.close());
  let success = true;
  const client = new FxTwitterClient(cache, async () => Response.json(success ? user() : { code: 404, message: "not found", user: null }));
  await client.fetchUser("alice");
  success = false;
  assert.equal((await client.fetchUser("alice", true)).code, 404);
  const saved = await client.fetchUser("alice");
  assert.equal(saved.cache.cached, true);
  assert.equal(saved.user?.name, "Alice");
});

test("conversation and timeline responses populate the tweet cache", async (t) => {
  const cache = new SqliteCache(":memory:");
  t.after(() => cache.close());
  const calls: string[] = [];
  const client = new FxTwitterClient(cache, async (url) => {
    calls.push(String(url));
    if (String(url).includes("/conversation/")) {
      return Response.json({
        code: 200,
        message: "OK",
        status: { id: "100", text: "conv root", author: { name: "Alice", screen_name: "alice" } },
        thread: [
          { id: "100", text: "conv root", author: { name: "Alice", screen_name: "alice" } },
          { id: "101", text: "conv child", author: { name: "Alice", screen_name: "alice" } },
        ],
        replies: [
          { id: "102", text: "conv reply", author: { name: "Bob", screen_name: "bob" } },
        ],
      });
    }
    if (String(url).includes("/statuses")) {
      return Response.json({
        code: 200,
        message: "OK",
        results: [
          { id: "200", text: "timeline tweet", author: { name: "Alice", screen_name: "alice" } },
        ],
      });
    }
    return Response.json(tweet("999", "fallback"));
  });

  // Fetch conversation 100
  await client.fetchConversation("100");
  assert.equal(calls.length, 1);

  // Subsequent fetchTweet on 100, 101, and 102 should hit cache without upstream requests
  const t100 = await client.fetchTweet("alice", "100");
  assert.equal(t100.cache.cached, true);
  assert.equal(t100.tweet?.text, "conv root");

  const t101 = await client.fetchTweet("alice", "101");
  assert.equal(t101.cache.cached, true);
  assert.equal(t101.tweet?.text, "conv child");

  const t102 = await client.fetchTweet("bob", "102");
  assert.equal(t102.cache.cached, true);
  assert.equal(t102.tweet?.text, "conv reply");
  assert.equal(calls.length, 1);

  // Fetch timeline
  await client.fetchUserTimeline("alice", 10);
  assert.equal(calls.length, 2);

  // Subsequent fetchTweet on 200 should hit cache
  const t200 = await client.fetchTweet("alice", "200");
  assert.equal(t200.cache.cached, true);
  assert.equal(t200.tweet?.text, "timeline tweet");
  assert.equal(calls.length, 2);
});
