import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CacheInfo {
  cached: boolean;
  fetchedAt: number;
}

export interface CachedValue<T> extends CacheInfo {
  value: T;
}

export function defaultCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.X_SCRAPER_CACHE_DB || join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "x-scraper-mcp", "responses.sqlite3");
}

/** Successful API responses persist until explicitly refreshed or removed. No TTL. */
export class SqliteCache {
  private db?: DatabaseSync;
  private readonly pending = new Map<string, Promise<CachedValue<unknown>>>();
  private readonly warnings = new Set<string>();
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  constructor(
    readonly path = defaultCachePath(),
    options: { now?: () => number; warn?: (message: string) => void } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.warn = options.warn ?? ((message) => console.error(message));
    try {
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(path);
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS response_cache (
          kind TEXT NOT NULL,
          cache_key TEXT NOT NULL,
          body TEXT NOT NULL,
          fetched_at INTEGER NOT NULL,
          PRIMARY KEY (kind, cache_key)
        ) STRICT;
      `);
    } catch (error) {
      this.close();
      this.report("open", error);
    }
  }

  get enabled(): boolean {
    return this.db !== undefined;
  }

  private report(operation: string, error: unknown): void {
    if (this.warnings.has(operation)) return;
    this.warnings.add(operation);
    this.warn(`SQLite cache ${operation} failed; continuing without that cache operation: ${error}`);
  }

  private read<T>(kind: string, key: string, accept: (value: unknown) => value is T): CachedValue<T> | undefined {
    if (!this.db) return;
    try {
      const row = this.db.prepare("SELECT body, fetched_at FROM response_cache WHERE kind = ? AND cache_key = ?").get(kind, key);
      if (!row) return;
      let value: unknown;
      try {
        value = JSON.parse(row.body as string);
      } catch {
        // Only discard the malformed entry, never the whole database.
      }
      if (accept(value) && typeof row.fetched_at === "number" && Number.isSafeInteger(row.fetched_at)
        && Number.isFinite(new Date(row.fetched_at).getTime())) {
        return { value, cached: true, fetchedAt: row.fetched_at };
      }
      this.db.prepare("DELETE FROM response_cache WHERE kind = ? AND cache_key = ?").run(kind, key);
    } catch (error) {
      this.report("read", error);
    }
  }

  private write<T>(kind: string, key: string, value: T, fetchedAt: number): void {
    if (!this.db) return;
    try {
      this.db.prepare(`
        INSERT INTO response_cache (kind, cache_key, body, fetched_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(kind, cache_key) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at
      `).run(kind, key, JSON.stringify(value), fetchedAt);
    } catch (error) {
      this.report("write", error);
    }
  }

  set<T>(kind: string, key: string, value: T): void {
    this.write(kind, key, value, this.now());
  }

  async getOrFetch<T>(
    kind: string,
    key: string,
    fetchValue: () => Promise<T>,
    accept: (value: unknown) => value is T,
    refresh = false,
  ): Promise<CachedValue<T>> {
    if (!refresh) {
      const saved = this.read(kind, key, accept);
      if (saved) return saved;
    }
    // Concurrent misses/refreshes for the same item share one upstream request.
    const pendingKey = JSON.stringify([kind, key]);
    const existing = this.pending.get(pendingKey);
    if (existing) return existing as Promise<CachedValue<T>>;
    const request = (async () => {
      const value = await fetchValue();
      const fetchedAt = this.now();
      if (accept(value)) this.write(kind, key, value, fetchedAt);
      return { value, cached: false, fetchedAt };
    })();
    this.pending.set(pendingKey, request);
    try {
      return await request;
    } finally {
      this.pending.delete(pendingKey);
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}

export function formatCacheInfo(info: CacheInfo, createdTimestamp?: number): string {
  let extra = "";
  if (info.cached && typeof createdTimestamp === "number" && createdTimestamp > 0) {
    const createdMs = createdTimestamp > 1e11 ? createdTimestamp : createdTimestamp * 1000;
    const ageSincePost = info.fetchedAt - createdMs;
    const cacheAge = Date.now() - info.fetchedAt;
    // If fetched within 48 hours of posting and cached more than 15 minutes ago
    if (ageSincePost >= 0 && ageSincePost < 48 * 3600 * 1000 && cacheAge > 15 * 60 * 1000) {
      extra = "\n💡 *Tip: This post was saved within 48 hours of publication. If the author added follow-up tweets or replies, use refresh=true to retrieve recent updates.*";
    }
  }
  return `\n\n*Data fetched: ${new Date(info.fetchedAt).toISOString()} (${info.cached ? "saved response" : "upstream response"}). Saved data has no expiry; use refresh=true to fetch again.*${extra}`;
}
