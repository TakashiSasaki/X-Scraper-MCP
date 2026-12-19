import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const author = { id: "1", screen_name: "alice", name: "Alice", description: "A profile", joined: "2020", followers: 12, following: 1, tweets: 2, likes: 3, protected: false, url: "https://x.com/alice" };
const post = (id: string, parent: string | null) => ({ id, text: `post ${id}`, author, replies: 1, likes: 2, retweets: 3, views: 4, created_at: "2020", created_timestamp: Number(id), replying_to: parent ? "alice" : null, replying_to_status: parent, source: "fixture", url: `https://x.com/alice/status/${id}` });

for (const artifact of ["index.js", "index.cjs"]) {
  test(`MCP ${artifact}: shared cache, thread refresh, errors, and persistence across server restart`, { timeout: 30_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "x-mcp-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const feedPath = join(dir, "feed.json");
    const requestsPath = join(dir, "requests.txt");
    const feed = { tweets: { "10": post("10", null), "11": post("11", "10") }, user: author };
    writeFileSync(feedPath, JSON.stringify(feed));
    writeFileSync(requestsPath, "");
    const requests = () => readFileSync(requestsPath, "utf8").trim().split("\n").filter(Boolean);
    const apiRequests = () => requests().filter(url => url.includes("api.fxtwitter.com"));
    const serverCwd = join(dir, "app");
    mkdirSync(serverCwd, { recursive: true });
    const baseEnv = {
      PATH: process.env.PATH!,
      HOME: join(dir, "home"),
      XDG_CACHE_HOME: join(dir, "xdg-cache"),
      X_SCRAPER_CACHE_DB: join(dir, "responses.sqlite3"),
      X_SCRAPER_TEST_FEED: feedPath,
      X_SCRAPER_TEST_REQUESTS: requestsPath,
    };
    const open = async (envOverrides: Record<string, string> = {}) => {
      const client = new Client({ name: "cache-regression", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", join(root, "test/fixtures/upstream.mjs"), join(root, "dist", artifact)],
        env: { ...baseEnv, ...envOverrides },
        cwd: serverCwd,
        stderr: "pipe",
      });
      await client.connect(transport);
      return client;
    };
    let client = await open();
    t.after(async () => client.close());
    const call = async (name: string, args: Record<string, unknown>, expectError = false) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), expectError);
      return (result.content as Array<{ type: string; text: string }>).filter(item => item.type === "text").map(item => item.text).join("\n");
    };

    assert.match(client.getServerVersion()!.version, /^1\.0\.0\+local\.[a-f0-9]{12}(\.dirty)?$/);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map(tool => tool.name), ["read_tweet", "read_thread", "read_user", "read_user_timeline", "read_conversation", "read_trends", "download_media", "analyze_media"]);
    for (const tool of tools.filter(tool => tool.name !== "analyze_media")) assert(tool.inputSchema.properties?.refresh);
    for (const tool of tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
    }

    assert.match(await call("read_tweet", { url: "https://x.com/alice/status/10" }), /upstream response/);
    assert.match(await call("read_tweet", { url: "10" }), /saved response/);
    assert.equal(apiRequests().length, 1);
    await call("read_user", { user: " @ALICE " });
    assert.match(await call("read_user", { user: "https://x.com/alice" }), /saved response/);
    assert.equal(apiRequests().length, 2);

    assert.match(await call("read_thread", { urls: "https://x.com/alice/status/11" }), /3 tweets/);
    assert.equal(apiRequests().length, 4); // child and conversation fetched
    const before = requests().length;
    const storedThread = await call("read_thread", { urls: "https://x.com/alice/status/10" });
    assert.match(storedThread, /3 tweets/);
    assert.equal((storedThread.match(/saved response/g) || []).length, 3);
    assert.equal(apiRequests().length, 4);
    assert.equal(requests().length, before + 1); // child discovery remains live
    await call("read_thread", { urls: "11", refresh: true });
    assert.equal(apiRequests().length, 7); // child, parent, and conversation refresh
    await call("download_media", { url: "10", output_dir: join(dir, "media") });
    assert.equal(apiRequests().length, 7); // tweet metadata shares the cache

    // Media retrieval tests with tweet 12
    feed.tweets["12"] = {
      ...post("12", null),
      text: "post with media",
      media: {
        photos: [
          { url: "https://pbs.twimg.com/media/photo1.jpg", width: 1200, height: 800 },
          { url: "https://pbs.twimg.com/media/photo2.jpg", width: 800, height: 600 },
        ],
        videos: [
          { url: "https://video.twimg.com/video1.mp4", thumbnail_url: "https://pbs.twimg.com/media/thumb1.jpg", width: 1920, height: 1080, type: "video" },
        ],
      },
    };
    feed.tweets["13"] = {
      ...post("13", null),
      text: "quoting rikiya",
      quote: {
        id: "2117313742891327994",
        url: "https://x.com/rikiyatakehi/status/2117313742891327994",
        text: "original quote text",
        author: { id: "9", screen_name: "rikiyatakehi", name: "Rikiya Takehi" },
        created_at: "2026-11-03",
        media: {
          photos: [{ url: "https://pbs.twimg.com/media/quote_photo.png", width: 100, height: 100 }],
        },
      },
    };
    writeFileSync(feedPath, JSON.stringify(feed));

    const resMedia = await client.callTool({ name: "read_tweet", arguments: { url: "12", include_media: true } });
    assert.equal(resMedia.content.length, 4); // 1 text + 2 photos + 1 video thumbnail
    assert.equal(resMedia.content[0].type, "text");
    assert.equal(resMedia.content[1].type, "image");
    assert.equal((resMedia.content[1] as any).mimeType, "image/png");
    assert.equal(resMedia.content[2].type, "image");
    assert.equal(resMedia.content[3].type, "image");
    assert.equal(apiRequests().length, 8); // tweet 12 was fetched

    // download_media without output_dir
    const resDlNoDir = await client.callTool({ name: "download_media", arguments: { url: "12" } });
    assert.equal(resDlNoDir.content.length, 3);
    const dlNoDirText = (resDlNoDir.content[0] as any).text;
    assert.match(dlNoDirText, /PHOTO #1/);
    assert.match(dlNoDirText, /VIDEO #3/);
    assert.match(dlNoDirText, /video1\.mp4/);
    assert.match(dlNoDirText, /Thumbnail/i);
    assert.equal(apiRequests().length, 8); // metadata cached

    // download_media with output_dir
    const outDir = join(dir, "saved_media");
    const resDlDir = await client.callTool({ name: "download_media", arguments: { url: "12", output_dir: outDir } });
    assert.match((resDlDir.content[0] as any).text, /saved to/);
    assert(existsSync(join(outDir, "12_0.jpg")));
    assert(existsSync(join(outDir, "12_1.jpg")));
    assert(existsSync(join(outDir, "12_2.mp4")));

    // Quoted tweet formatted output test
    const quoteOutput = await call("read_tweet", { url: "13" });
    assert.match(quoteOutput, /Quoted tweet:/);
    assert.match(quoteOutput, /https:\/\/x\.com\/rikiyatakehi\/status\/2117313742891327994/);
    assert.match(quoteOutput, /ID: `2117313742891327994`/);
    assert.match(quoteOutput, /quote_photo\.png/);

    // download_media with include_thread
    const resDlThread = await client.callTool({ name: "download_media", arguments: { url: "10", include_thread: true } });
    assert.equal(Boolean(resDlThread.isError), false);
    assert.match((resDlThread.content[0] as any).text, /No media found/);

    // analyze_media tests: validation, tweet parsing, and error paths
    const resOcrNoPhotos = await client.callTool({ name: "analyze_media", arguments: { image: "https://x.com/alice/status/10" } });
    assert.equal(resOcrNoPhotos.isError, true);
    assert.match((resOcrNoPhotos.content[0] as any).text, /does not contain any photos/);

    const resOcrOutOfRange = await client.callTool({ name: "analyze_media", arguments: { image: "12", photo_index: 99 } });
    assert.equal(resOcrOutOfRange.isError, true);
    assert.match((resOcrOutOfRange.content[0] as any).text, /out of range/);

    const resOcrBadFile = await client.callTool({ name: "analyze_media", arguments: { image: join(dir, "missing.jpg") } });
    assert.equal(resOcrBadFile.isError, true);
    assert.match((resOcrBadFile.content[0] as any).text, /Could not read file/);

    // index.js is the shipped entrypoint; its test fixture supplies deterministic OCR.
    // The legacy bundle is separately checked for catalog/version parity.
    if (artifact === "index.js") {
      const ocrCachePath = join(dir, "xdg-cache", "x-scraper-mcp", "tesseract");
      const resOcrValid = await client.callTool({ name: "analyze_media", arguments: { image: "12", photo_index: 0, lang: "eng+jpn" } });
      assert.equal(Boolean(resOcrValid.isError), false);
      assert.equal(resOcrValid.content.length, 2);
      assert.equal(resOcrValid.content[0].type, "text");
      assert.match((resOcrValid.content[0] as any).text, /fixture OCR output/);
      assert.equal(resOcrValid.content[1].type, "image");
      assert.equal((resOcrValid.content[1] as any).mimeType, "image/png");
      assert.equal((resOcrValid.structuredContent as any).lang, "eng+jpn");
      assert.ok(existsSync(ocrCachePath));
      assert.ok(requests().includes(`OCR eng+jpn ${ocrCachePath}`));

      for (const [label, cacheEnv, cacheValue, unsafePath] of [
        ["relative-xdg", "XDG_CACHE_HOME", "relative-cache", join(serverCwd, "relative-cache")],
        ["in-release-xdg", "XDG_CACHE_HOME", join(serverCwd, "in-release-xdg"), join(serverCwd, "in-release-xdg")],
        ["relative-override", "X_SCRAPER_OCR_CACHE_DIR", "relative-cache", join(serverCwd, "relative-cache")],
        ["in-release-override", "X_SCRAPER_OCR_CACHE_DIR", join(serverCwd, "in-release-override"), join(serverCwd, "in-release-override")],
      ]) {
        const isolatedRequests = join(dir, `${label}-requests.txt`);
        writeFileSync(isolatedRequests, "");
        const invalidCacheClient = await open({
          [cacheEnv]: cacheValue,
          X_SCRAPER_CACHE_DB: join(dir, `${label}.sqlite3`),
          X_SCRAPER_TEST_REQUESTS: isolatedRequests,
        });
        try {
          const invalidCacheResult = await invalidCacheClient.callTool({ name: "analyze_media", arguments: { image: "12", photo_index: 0, lang: "eng+jpn" } });
          assert.equal(Boolean(invalidCacheResult.isError), true);
          const errorText = (invalidCacheResult.content as Array<{ type: string; text?: string }>).filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
          assert.match(errorText, /XDG_CACHE_HOME.*absolute|X_SCRAPER_OCR_CACHE_DIR.*absolute|Tesseract OCR cache must be outside/i);
          assert.equal(existsSync(unsafePath), false);
          assert.doesNotMatch(readFileSync(isolatedRequests, "utf8"), /^OCR /m);
        } finally {
          await invalidCacheClient.close();
        }
      }
    }
    // New tools: read_user_timeline, read_conversation, read_trends
    const resTimeline = await client.callTool({ name: "read_user_timeline", arguments: { user: "alice", count: 5 } });
    assert.match((resTimeline.content[0] as any).text, /Timeline for @alice/);
    assert.match((resTimeline.content[0] as any).text, /post 10/);

    const resConv = await client.callTool({ name: "read_conversation", arguments: { url: "10" } });
    assert.match((resConv.content[0] as any).text, /Conversation Thread by @alice \(2 post\(s\)\)/);
    assert.match((resConv.content[0] as any).text, /Top Replies \(1\)/);
    assert.match((resConv.content[0] as any).text, /great reply from bob/);
    assert.match((resConv.content[0] as any).text, /In reply to original post/);
    assert.doesNotMatch((resConv.content[0] as any).text, /Source:\s*undefined/);

    const resConvMedia = await client.callTool({ name: "read_conversation", arguments: { url: "12", include_media: true } });
    assert.equal(resConvMedia.content.length, 4); // 1 text + 2 photos + 1 video thumbnail
    assert.equal(resConvMedia.content[0].type, "text");
    assert.equal(resConvMedia.content[1].type, "image");

    const resTrends = await client.callTool({ name: "read_trends", arguments: {} });
    assert.match((resTrends.content[0] as any).text, /Trending Topics on X/);
    assert.match((resTrends.content[0] as any).text, /Artificial Intelligence/);

    // Parameter alias tests
    const resAliasTweet1 = await client.callTool({ name: "read_tweet", arguments: { url_or_id: "10" } });
    assert.equal(Boolean(resAliasTweet1.isError), false);
    assert.match((resAliasTweet1.content[0] as any).text, /post 10/);
    assert.ok(resAliasTweet1.structuredContent);
    assert.equal((resAliasTweet1.structuredContent as any).cache_status, "HIT");
    assert.equal((resAliasTweet1.structuredContent as any).returned_count, 1);
    assert.equal((resAliasTweet1.structuredContent as any).total_count, 1);
    assert.equal((resAliasTweet1.structuredContent as any).truncated, false);
    assert.equal(typeof (resAliasTweet1.structuredContent as any).retrieved_at, "string");

    const resAliasTweet2 = await client.callTool({ name: "read_tweet", arguments: { tweet_id: "10" } });
    assert.equal(Boolean(resAliasTweet2.isError), false);

    const resAliasTweet3 = await client.callTool({ name: "read_tweet", arguments: { id: "10" } });
    assert.equal(Boolean(resAliasTweet3.isError), false);

    // Empty/whitespace primary parameter falls back to non-empty alias
    const resEmptyPrimaryTweet = await client.callTool({ name: "read_tweet", arguments: { url: "  ", tweet_id: "10" } });
    assert.equal(Boolean(resEmptyPrimaryTweet.isError), false);
    assert.match((resEmptyPrimaryTweet.content[0] as any).text, /post 10/);

    // Flexible URL formats
    const resMobileTweet = await client.callTool({ name: "read_tweet", arguments: { url: "https://mobile.twitter.com/alice/status/10?s=20" } });
    assert.equal(Boolean(resMobileTweet.isError), false);

    const resWebStatus = await client.callTool({ name: "read_tweet", arguments: { url: "<https://x.com/i/web/status/10>" } });
    assert.equal(Boolean(resWebStatus.isError), false);

    // Thread alias
    const resThreadAlias = await client.callTool({ name: "read_thread", arguments: { url: "10" } });
    assert.equal(Boolean(resThreadAlias.isError), false);

    // User aliases
    const resUserAlias1 = await client.callTool({ name: "read_user", arguments: { username: "alice" } });
    assert.equal(Boolean(resUserAlias1.isError), false);
    const resUserAlias2 = await client.callTool({ name: "read_user", arguments: { handle: "@alice" } });
    assert.equal(Boolean(resUserAlias2.isError), false);

    // User timeline aliases
    const resTimelineAlias = await client.callTool({ name: "read_user_timeline", arguments: { username: "alice", count: 5 } });
    assert.equal(Boolean(resTimelineAlias.isError), false);

    // Conversation alias
    const resConvAlias = await client.callTool({ name: "read_conversation", arguments: { url_or_id: "10" } });
    assert.equal(Boolean(resConvAlias.isError), false);
    assert.ok(resConvAlias.structuredContent);
    assert.equal(typeof (resConvAlias.structuredContent as any).returned_count, "number");
    assert.equal(typeof (resConvAlias.structuredContent as any).total_count, "number");
    assert.equal(typeof (resConvAlias.structuredContent as any).truncated, "boolean");
    assert.equal(typeof (resConvAlias.structuredContent as any).author_post_count, "number");
    assert.equal(typeof (resConvAlias.structuredContent as any).reply_returned_count, "number");
    assert.equal(typeof (resConvAlias.structuredContent as any).reply_total_count, "number");
    const resConvEmptyPrimary = await client.callTool({ name: "read_conversation", arguments: { url: "", tweet_id: "10" } });
    assert.equal(Boolean(resConvEmptyPrimary.isError), false);

    // OCR alias success is covered on the shipped entrypoint with fixture OCR.
    if (artifact === "index.js") {
      const resOcrAlias = await client.callTool({ name: "analyze_media", arguments: { image_url: "12", photo_index: 0, lang: "eng+jpn" } });
      assert.equal(Boolean(resOcrAlias.isError), false);
      assert.equal((resOcrAlias.structuredContent as any).lang, "eng+jpn");
    }

    // Direct media download
    const resDirectMedia = await client.callTool({ name: "download_media", arguments: { url: "https://pbs.twimg.com/media/photo1.jpg", output_dir: join(dir, "media") } });
    assert.equal(Boolean(resDirectMedia.isError), false);
    assert.match((resDirectMedia.content[0] as any).text, /Direct Media Download/);
    assert.match((resDirectMedia.content[0] as any).text, /photo1\.jpg/);
    assert.equal(existsSync(join(dir, "media/photo1.jpg")), true);

    await call("read_tweet", { url: "invalid" }, true);
    await call("read_tweet", { url: "404" }, true);
    await call("read_tweet", { url: "404" }, true);
    assert.equal(apiRequests().length, 14); // error responses weren't saved

    await client.close();
    client = await open();
    assert.match(await call("read_tweet", { url: "10" }), /saved response/);
    assert.match(await call("read_user", { user: "alice" }), /saved response/);
    assert.equal(apiRequests().length, 14);
    feed.tweets["10"].text = "updated post";
    writeFileSync(feedPath, JSON.stringify(feed));
    assert.doesNotMatch(await call("read_tweet", { url: "10" }), /updated post/);
    assert.match(await call("read_tweet", { url: "10", refresh: true }), /updated post/);
    assert.match(await call("read_tweet", { url: "10" }), /updated post/);
    assert.equal(apiRequests().length, 15);
  });
}

test("both entrypoints expose the fork revision with --version", () => {
  for (const artifact of ["index.js", "index.cjs"]) {
    const version = execFileSync(process.execPath, [join(root, "dist", artifact), "--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    assert.match(version, /^1\.0\.0\+local\.[a-f0-9]{12}(\.dirty)?$/);
  }
});
