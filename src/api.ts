import { SqliteCache, type CacheInfo } from "./cache.js";
import type { FxTweetResponse, FxUserResponse } from "./types.js";

const API_BASE = "https://api.fxtwitter.com";

export type CachedTweetResponse = FxTweetResponse & { cache: CacheInfo };
export type CachedUserResponse = FxUserResponse & { cache: CacheInfo };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class FxTwitterClient {
  constructor(private readonly cache: SqliteCache, private readonly fetchImpl: typeof fetch = fetch) {}

  private async request<T>(path: string): Promise<T> {
    const response = await this.fetchImpl(`${API_BASE}${path}`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`FxTwitter API returned ${response.status}: ${response.statusText}`);
    return response.json() as Promise<T>;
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
}
