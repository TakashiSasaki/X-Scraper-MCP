import { performance } from "node:perf_hooks";
import { SqliteCache, type CacheInfo } from "./cache.js";
import type {
  FxTweetResponse,
  FxUserResponse,
  FxUserTimelineResponse,
  FxConversationResponse,
  FxTrendsResponse,
} from "./types.js";

const API_BASE = "https://api.fxtwitter.com";

export type CachedTweetResponse = FxTweetResponse & { cache: CacheInfo };
export type CachedUserResponse = FxUserResponse & { cache: CacheInfo };
export type CachedTimelineResponse = FxUserTimelineResponse & { cache: CacheInfo };
export type CachedConversationResponse = FxConversationResponse & { cache: CacheInfo };
export type CachedTrendsResponse = FxTrendsResponse & { cache: CacheInfo };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class FxTwitterClient {
  constructor(private readonly cache: SqliteCache, private readonly fetchImpl: typeof fetch = fetch) {}

  private async request<T>(path: string): Promise<T> {
    const start = performance.now();
    try {
      const response = await this.fetchImpl(`${API_BASE}${path}`, { signal: AbortSignal.timeout(30_000) });
      const ms = Math.round(performance.now() - start);
      if (!response.ok) {
        console.error(
          `upstream_api_error ${JSON.stringify({ backend: "fxtwitter", error_code: "upstream_http_error", error_reason: "http_status", status: response.status, ms })}`
        );
        throw new Error(`FxTwitter API returned ${response.status}: ${response.statusText}`);
      }
      return response.json() as Promise<T>;
    } catch (err: unknown) {
      const ms = Math.round(performance.now() - start);
      if (!String(err).includes("FxTwitter API returned")) {
        const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        console.error(
          `upstream_api_error ${JSON.stringify({ backend: "fxtwitter", error_code: timeout ? "upstream_timeout" : "upstream_transport_error", error_reason: timeout ? "deadline_exceeded" : "request_failed", ms })}`
        );
      }
      throw err;
    }
  }

  async fetchTweet(username: string, tweetId: string, refresh = false): Promise<CachedTweetResponse> {
    const result = await this.cache.getOrFetch(
      "tweet", tweetId,
      () => this.request<FxTweetResponse>(`/${encodeURIComponent(username)}/status/${encodeURIComponent(tweetId)}`),
      (value): value is FxTweetResponse => isRecord(value) && value.code === 200 && isRecord(value.tweet)
        && value.tweet.id === tweetId && typeof value.tweet.text === "string"
        && isRecord(value.tweet.author) && typeof value.tweet.author.screen_name === "string"
        && typeof value.tweet.author.name === "string",
      refresh,
    );
    return { ...result.value, cache: { cached: result.cached, fetchedAt: result.fetchedAt } };
  }

  async fetchUser(username: string, refresh = false): Promise<CachedUserResponse> {
    const key = username.trim().toLowerCase();
    const result = await this.cache.getOrFetch(
      "user", key,
      () => this.request<FxUserResponse>(`/${encodeURIComponent(key)}`),
      (value): value is FxUserResponse => isRecord(value) && value.code === 200 && isRecord(value.user)
        && typeof value.user.screen_name === "string" && value.user.screen_name.toLowerCase() === key
        && typeof value.user.name === "string",
      refresh,
    );
    return { ...result.value, cache: { cached: result.cached, fetchedAt: result.fetchedAt } };
  }

  async fetchUserTimeline(username: string, count = 20, refresh = false): Promise<CachedTimelineResponse> {
    const key = username.trim().toLowerCase();
    const safeCount = Math.min(Math.max(1, count), 20);
    const cacheKey = `${key}:${safeCount}`;
    const result = await this.cache.getOrFetch(
      "timeline", cacheKey,
      async () => {
        const res = await this.request<FxUserTimelineResponse>(`/2/profile/${encodeURIComponent(key)}/statuses?count=${safeCount}`);
        if (isRecord(res) && res.code === 200 && Array.isArray(res.results)) {
          for (const item of res.results) {
            if (isRecord(item) && typeof item.id === "string") {
              this.cache.set("tweet", item.id, { code: 200, message: "OK", tweet: item });
            }
          }
        }
        return res;
      },
      (value): value is FxUserTimelineResponse => isRecord(value) && value.code === 200 && Array.isArray(value.results),
      refresh,
    );
    return { ...result.value, cache: { cached: result.cached, fetchedAt: result.fetchedAt } };
  }

  async fetchConversation(tweetId: string, refresh = false): Promise<CachedConversationResponse> {
    const id = tweetId.trim();
    const result = await this.cache.getOrFetch(
      "conversation", id,
      async () => {
        const conv = await this.request<FxConversationResponse>(`/2/conversation/${encodeURIComponent(id)}`);
        if (isRecord(conv) && conv.code === 200) {
          if (isRecord(conv.status) && typeof conv.status.id === "string") {
            this.cache.set("tweet", conv.status.id, { code: 200, message: "OK", tweet: conv.status });
          }
          if (Array.isArray(conv.thread)) {
            for (const item of conv.thread) {
              if (isRecord(item) && typeof item.id === "string") {
                this.cache.set("tweet", item.id, { code: 200, message: "OK", tweet: item });
              }
            }
          }
          if (Array.isArray(conv.replies)) {
            for (const item of conv.replies) {
              if (isRecord(item) && typeof item.id === "string") {
                this.cache.set("tweet", item.id, { code: 200, message: "OK", tweet: item });
              }
            }
          }
        }
        return conv;
      },
      (value): value is FxConversationResponse => isRecord(value) && value.code === 200 && isRecord(value.status),
      refresh,
    );
    return { ...result.value, cache: { cached: result.cached, fetchedAt: result.fetchedAt } };
  }

  async fetchTrends(refresh = false): Promise<CachedTrendsResponse> {
    const result = await this.cache.getOrFetch(
      "trends", "current",
      () => this.request<FxTrendsResponse>("/2/trends"),
      (value): value is FxTrendsResponse => isRecord(value) && value.code === 200 && Array.isArray(value.trends),
      refresh,
    );
    return { ...result.value, cache: { cached: result.cached, fetchedAt: result.fetchedAt } };
  }
}
