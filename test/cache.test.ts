import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SqliteCache, defaultCachePath } from "../src/cache.js";

const isString = (value: unknown): value is string => typeof value === "string";
const unexpectedFetch = async (): Promise<string> => { throw new Error("Upstream must not be called"); };

test("SQLite entries survive reopening and a 100-year clock advance without expiry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "nested", "responses.sqlite3");
  let now = 1_000;
  const first = new SqliteCache(path, { now: () => now });
  assert.equal(first.enabled, true);
  assert.deepEqual(await first.getOrFetch("tweet", "20", async () => "saved", isString), { value: "saved", cached: false, fetchedAt: 1_000 });
  first.close();
  now += 100 * 365 * 24 * 60 * 60 * 1_000;
  const reopened = new SqliteCache(path, { now: () => now });
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.getOrFetch("tweet", "20", unexpectedFetch, isString), { value: "saved", cached: true, fetchedAt: 1_000 });
});

test("refresh replaces the stored value and timestamp; failed refresh returns its error without erasing good data", async (t) => {
  let now = 1_000;
  const cache = new SqliteCache(":memory:", { now: () => now });
  t.after(() => cache.close());
  await cache.getOrFetch("tweet", "20", async () => "old", isString);
  now = 2_000;
  assert.deepEqual(await cache.getOrFetch("tweet", "20", async () => "new", isString, true), { value: "new", cached: false, fetchedAt: 2_000 });
  await assert.rejects(cache.getOrFetch("tweet", "20", async () => { throw new Error("offline"); }, isString, true), /offline/);
  assert.deepEqual(await cache.getOrFetch("tweet", "20", unexpectedFetch, isString), { value: "new", cached: true, fetchedAt: 2_000 });
});

test("concurrent misses and refreshes share a request, and failures release the in-flight slot", async (t) => {
  const cache = new SqliteCache(":memory:");
  t.after(() => cache.close());
  let finish!: (value: string) => void;
  let calls = 0;
  const load = () => { calls++; return new Promise<string>((resolve) => { finish = resolve; }); };
  const requests = [cache.getOrFetch("tweet", "20", load, isString), cache.getOrFetch("tweet", "20", load, isString, true)];
  assert.equal(calls, 1);
  finish("once");
  assert.deepEqual((await Promise.all(requests)).map((result) => result.value), ["once", "once"]);
  await assert.rejects(cache.getOrFetch("tweet", "21", async () => { throw new Error("retry me"); }, isString), /retry me/);
  assert.equal((await cache.getOrFetch("tweet", "21", async () => "retried", isString)).value, "retried");
});

test("cache kinds and keys remain distinct, including SQL metacharacters", async (t) => {
  const cache = new SqliteCache(":memory:");
  t.after(() => cache.close());
  const key = "'); DROP TABLE response_cache; --";
  await cache.getOrFetch("tweet", key, async () => "post", isString);
  await cache.getOrFetch("user", key, async () => "profile", isString);
  assert.equal((await cache.getOrFetch("tweet", key, unexpectedFetch, isString)).value, "post");
  assert.equal((await cache.getOrFetch("user", key, unexpectedFetch, isString)).value, "profile");
});

test("malformed JSON, invalid timestamps, and rejected payloads are refetched without deleting other entries", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "responses.sqlite3");
  const cache = new SqliteCache(path);
  t.after(() => cache.close());
  await cache.getOrFetch("tweet", "good", async () => "keep", isString);
  const sql = new DatabaseSync(path);
  t.after(() => sql.close());
  const insert = sql.prepare("INSERT INTO response_cache VALUES (?, ?, ?, ?)");
  insert.run("tweet", "json", "{broken", 100);
  insert.run("tweet", "shape", JSON.stringify({ unexpected: true }), 100);
  insert.run("tweet", "timestamp", JSON.stringify("unusable date"), Number.MAX_SAFE_INTEGER);
  for (const key of ["json", "shape", "timestamp"]) {
    assert.equal((await cache.getOrFetch("tweet", key, async () => "repaired", isString)).cached, false);
    assert.equal((await cache.getOrFetch("tweet", key, unexpectedFetch, isString)).value, "repaired");
  }
  assert.equal((await cache.getOrFetch("tweet", "good", unexpectedFetch, isString)).value, "keep");
});

test("an unavailable database never prevents successful upstream retrieval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x-cache-"));
  const warnings: string[] = [];
  const cache = new SqliteCache(dir, { warn: (message) => warnings.push(message) });
  try {
    assert.equal(cache.enabled, false);
    assert.equal((await cache.getOrFetch("tweet", "20", async () => "live", isString)).value, "live");
    assert.equal(warnings.length, 1);
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite read/write failures fall back to upstream and warn once per operation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const path = join(dir, "responses.sqlite3");
  const cache = new SqliteCache(path, { warn: (message) => warnings.push(message) });
  t.after(() => cache.close());
  const sql = new DatabaseSync(path);
  sql.exec("DROP TABLE response_cache");
  sql.close();
  for (let i = 0; i < 2; i++) assert.equal((await cache.getOrFetch("tweet", "20", async () => "live", isString)).value, "live");
  assert.equal(warnings.length, 2);
});

test("the cache path supports an explicit database and XDG cache home", () => {
  assert.equal(defaultCachePath({ X_SCRAPER_CACHE_DB: "/tmp/explicit.sqlite3", XDG_CACHE_HOME: "/tmp/xdg" }), "/tmp/explicit.sqlite3");
  assert.equal(defaultCachePath({ XDG_CACHE_HOME: "/tmp/xdg" }), "/tmp/xdg/x-scraper-mcp/responses.sqlite3");
});
