// Child-process-only fixture: no request can escape to the network.
import { appendFileSync, readFileSync } from "node:fs";

globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  appendFileSync(process.env.X_SCRAPER_TEST_REQUESTS, url.href + "\n");
  const feed = JSON.parse(readFileSync(process.env.X_SCRAPER_TEST_FEED, "utf8"));
  if (url.hostname === "syndication.twitter.com") {
    return new Response(Object.keys(feed.tweets).map(id => `<a href="https://x.com/alice/status/${id}">${id}</a>`).join("\n"));
  }
  if (url.hostname !== "api.fxtwitter.com") throw new Error("Unexpected fixture host");
  const id = url.pathname.match(/\/status\/(\d+)$/)?.[1];
  const value = id ? feed.tweets[id] : feed.user;
  return Response.json(value ? { code: 200, message: "OK", [id ? "tweet" : "user"]: value } : { code: 404, message: "not found", tweet: null });
};
