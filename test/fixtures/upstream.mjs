// Child-process-only fixture: no request can escape to the network.
import { appendFileSync, readFileSync } from "node:fs";
import Tesseract from "tesseract.js";

const DUMMY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

Tesseract.recognize = async (_image, langs, options) => {
  if (process.env.X_SCRAPER_TEST_REQUESTS) {
    appendFileSync(process.env.X_SCRAPER_TEST_REQUESTS, `OCR ${langs} ${options?.cachePath ?? ""}\n`);
  }
  return { data: { text: "fixture OCR output", confidence: 99 } };
};

globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  appendFileSync(process.env.X_SCRAPER_TEST_REQUESTS, url.href + "\n");
  const feed = JSON.parse(readFileSync(process.env.X_SCRAPER_TEST_FEED, "utf8"));
  if (url.hostname === "syndication.twitter.com") {
    return new Response(Object.keys(feed.tweets).map(id => `<a href="https://x.com/alice/status/${id}">${id}</a>`).join("\n"));
  }
  if (url.hostname === "pbs.twimg.com" || url.hostname === "video.twimg.com" || url.pathname.endsWith(".jpg") || url.pathname.endsWith(".png") || url.pathname.endsWith(".mp4")) {
    const isVideo = url.pathname.endsWith(".mp4");
    return new Response(isVideo ? Buffer.from("dummy video content") : DUMMY_PNG, {
      status: 200,
      headers: { "content-type": isVideo ? "video/mp4" : "image/png" }
    });
  }
  if (url.hostname !== "api.fxtwitter.com") throw new Error(`Unexpected fixture host: ${url.hostname}`);

  if (url.pathname.startsWith("/2/profile/") && url.pathname.endsWith("/statuses")) {
    const statuses = Object.values(feed.tweets);
    return Response.json({ code: 200, message: "OK", results: statuses });
  }
  if (url.pathname.startsWith("/2/conversation/")) {
    const convId = url.pathname.match(/\/2\/conversation\/(\d+)$/)?.[1];
    const status = convId ? feed.tweets[convId] : null;
    return Response.json(status ? {
      code: 200,
      message: "OK",
      status,
      thread: [status],
      replies: [
        {
          id: "99",
          text: "author follow up",
          author: feed.user,
          likes: 5,
          retweets: 1,
          created_at: "2026-11-02",
          url: "https://x.com/alice/status/99"
        },
        {
          id: "100",
          text: "great reply from bob",
          author: { id: "2", screen_name: "bob", name: "Bob", description: "Bob profile", joined: "2021", followers: 5, following: 2, tweets: 1, likes: 1, protected: false, url: "https://x.com/bob" },
          replying_to: "alice",
          replying_to_status: convId,
          likes: 3,
          retweets: 0,
          created_at: "2026-11-02",
          url: "https://x.com/bob/status/100"
        }
      ],
      author: status.author
    } : { code: 404, message: "not found", status: null });
  }
  if (url.pathname === "/2/trends") {
    return Response.json({
      code: 200,
      message: "OK",
      trends: [
        { name: "Artificial Intelligence", rank: 1, context: "Technology · Trending" },
        { name: "TypeScript", rank: 2, context: "Programming · Trending" }
      ]
    });
  }

  const id = url.pathname.match(/\/status\/(\d+)$/)?.[1];
  const value = id ? feed.tweets[id] : feed.user;
  return Response.json(value ? { code: 200, message: "OK", [id ? "tweet" : "user"]: value } : { code: 404, message: "not found", tweet: null });
};
