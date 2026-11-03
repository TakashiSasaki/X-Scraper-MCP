// Copyright (c) 2026 佐々木隆志 (Takashi Sasaki) <takashi316@gmail.com> (https://x.com/TakashiSasaki)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readCacheStatistics } from "../src/cacheStats.js";

const schema = "CREATE TABLE response_cache (kind TEXT, cache_key TEXT, body TEXT, fetched_at INTEGER)";
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("cache statistics include all kinds, UTF-8 bytes, embedded counts, and live WAL without exposing contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-public-stats-"));
  const path = join(dir, "responses.sqlite3");
  const writer = new DatabaseSync(path);
  try {
    writer.exec("PRAGMA journal_mode=WAL; " + schema);
    const rows: Array<[string, string, string, number]> = [
      ["tweet", "private-post-key", JSON.stringify({ tweet: { text: "非公開の集計用データ🦉" } }), 1_000],
      ["user", "private-user-key", JSON.stringify({ user: { name: "非公開の名前" } }), 2_000],
      ["timeline", "private-user-key:20", JSON.stringify({ results: [{}, {}] }), 3_000],
      ["conversation", "private-post-key", JSON.stringify({ status: {}, thread: [{}], replies: [{}, {}] }), 4_000],
      ["trends", "current", JSON.stringify({ trends: [{}, {}, {}] }), 5_000],
      ["future-kind", "private-key", "{}", 6_000],
      ["tweet", "bad-key", "{broken", Number.MAX_SAFE_INTEGER],
    ];
    const insert = writer.prepare("INSERT INTO response_cache VALUES (?, ?, ?, ?)");
    for (const row of rows) insert.run(...row);
    const before = [digest(path), digest(path + "-wal")];
    const stats = readCacheStatistics(path);
    assert.equal(stats.summary.entries, 7);
    assert.equal(stats.summary.json_bytes, rows.reduce((sum, row) => sum + Buffer.byteLength(row[2]), 0));
    assert.equal(stats.summary.oldest_fetched_at_utc, "1970-01-01T00:00:01.000Z");
    assert.equal(stats.summary.newest_fetched_at_utc, "1970-01-01T00:00:06.000Z");
    assert.equal(stats.groups.find(group => group.kind === "tweet")?.malformed_json_entries, 1);
    assert.equal(stats.groups.find(group => group.kind === "timeline")?.timeline_posts, 2);
    assert.equal(stats.groups.find(group => group.kind === "conversation")?.conversation_replies, 2);
    assert.equal(stats.groups.find(group => group.kind === "trends")?.trends_items, 3);
    assert.equal(stats.groups.find(group => group.kind === "future-kind")?.entries, 1);
    assert.equal(stats.total_file_bytes, stats.files.reduce((sum, file) => sum + file.bytes, 0));
    assert(stats.total_file_bytes > statSync(path).size);
    const serialized = JSON.stringify(stats);
    assert.doesNotMatch(serialized, /private-|非公開/);
    assert.equal(serialized.includes(dir), false);
    assert.deepEqual([digest(path), digest(path + "-wal")], before);
    insert.run("tweet", "new-post", "{}", 7_000);
    assert.equal(readCacheStatistics(path).summary.entries, 8); // never reuse an old aggregate
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty caches return zeros and absent sidecars; missing caches are never created", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-empty-stats-"));
  const path = join(dir, "responses.sqlite3");
  try {
    const writer = new DatabaseSync(path);
    writer.exec(schema);
    writer.close();
    const stats = readCacheStatistics(path);
    assert.equal(stats.summary.entries, 0);
    assert.equal(stats.summary.json_bytes, 0);
    assert.equal(stats.summary.oldest_fetched_at_utc, null);
    assert.deepEqual(stats.groups, []);
    assert(stats.files.filter(file => file.role !== "database").every(file => !file.exists));
    const missing = join(dir, "missing.sqlite3");
    assert.throws(() => readCacheStatistics(missing));
    assert.equal(existsSync(missing), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP statistics are fresh, uncached, aggregate-only, and fail without returning misleading zeros", { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "x-http-stats-"));
  const path = join(dir, "responses.sqlite3");
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode=WAL; " + schema);
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = (reserve.address() as { port: number }).port;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const child = spawn(process.execPath, [join(root, "dist/index.js"), "--transport", "http", "--port", String(port)], {
    env: { ...process.env, X_SCRAPER_CACHE_DB: path }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data.toString(); });
  try {
    const deadline = Date.now() + 5_000;
    while (!stderr.includes("listening on http://")) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error("Server did not start: " + stderr);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const url = `http://127.0.0.1:${port}/api/cache-stats`;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.match(first.headers.get("cache-control")!, /no-store/);
    assert.equal((await first.json() as any).summary.entries, 0);
    writer.prepare("INSERT INTO response_cache VALUES (?, ?, ?, ?)").run("tweet", "private-key", '{"text":"secret payload"}', 10_000);
    const fresh = await fetch(url + "?refresh=1");
    const data = await fresh.text();
    assert.equal(JSON.parse(data).summary.entries, 1);
    assert.doesNotMatch(data, /private-key|secret payload/);
    assert.equal(data.includes(dir), false);
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.match(head.headers.get("cache-control")!, /no-store/);
    const post = await fetch(url, { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
    writer.exec("DROP TABLE response_cache");
    const failed = await fetch(url);
    assert.equal(failed.status, 503);
    assert.match(failed.headers.get("cache-control")!, /no-store/);
    assert.deepEqual(await failed.json(), { error: "Cache statistics are temporarily unavailable" });
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
