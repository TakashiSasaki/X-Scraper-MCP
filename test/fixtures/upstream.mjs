// Child-process-only fixture: no request can escape to the network.
import { appendFileSync, readFileSync } from "node:fs";

const DUMMY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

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
  const id = url.pathname.match(/\/status\/(\d+)$/)?.[1];
  const value = id ? feed.tweets[id] : feed.user;
  return Response.json(value ? { code: 200, message: "OK", [id ? "tweet" : "user"]: value } : { code: 404, message: "not found", tweet: null });
};
