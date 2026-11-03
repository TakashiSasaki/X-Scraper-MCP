// Copyright (c) 2026 佐々木隆志 (Takashi Sasaki) <takashi316@gmail.com> (https://x.com/TakashiSasaki)
import { statSync } from "node:fs";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CacheGroupStats {
  kind: string;
  entries: number;
  json_bytes: number;
  malformed_json_entries: number;
  oldest_fetched_at: number | null;
  newest_fetched_at: number | null;
  timeline_posts: number;
  conversation_roots: number;
  conversation_thread_posts: number;
  conversation_replies: number;
  trends_items: number;
}

function iso(value: number | null): string | null {
  if (value === null) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function fileSize(path: string, role: string) {
  try {
    const stat = statSync(path);
    return { role, name: basename(path), exists: true, bytes: stat.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { role, name: basename(path), exists: false, bytes: 0 };
  }
}

/** A fresh, aggregate-only snapshot. No cache keys, post data, or local paths. */
export function readCacheStatistics(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec("BEGIN");
    const groups = database.prepare(`
      WITH entries AS (
        SELECT kind, LENGTH(CAST(body AS BLOB)) AS json_bytes,
          json_valid(body) AS valid_json,
          CASE WHEN json_valid(body) THEN body ELSE '{}' END AS safe_body,
          CASE WHEN typeof(fetched_at) = 'integer'
            AND fetched_at BETWEEN -8640000000000000 AND 8640000000000000
            THEN fetched_at ELSE NULL END AS valid_timestamp
        FROM response_cache
      )
      SELECT kind, COUNT(*) AS entries, SUM(json_bytes) AS json_bytes,
        SUM(CASE WHEN valid_json THEN 0 ELSE 1 END) AS malformed_json_entries,
        MIN(valid_timestamp) AS oldest_fetched_at, MAX(valid_timestamp) AS newest_fetched_at,
        SUM(CASE WHEN kind = 'timeline' AND json_type(safe_body, '$.results') = 'array'
          THEN json_array_length(safe_body, '$.results') ELSE 0 END) AS timeline_posts,
        SUM(CASE WHEN kind = 'conversation' AND json_type(safe_body, '$.status') = 'object'
          THEN 1 ELSE 0 END) AS conversation_roots,
        SUM(CASE WHEN kind = 'conversation' AND json_type(safe_body, '$.thread') = 'array'
          THEN json_array_length(safe_body, '$.thread') ELSE 0 END) AS conversation_thread_posts,
        SUM(CASE WHEN kind = 'conversation' AND json_type(safe_body, '$.replies') = 'array'
          THEN json_array_length(safe_body, '$.replies') ELSE 0 END) AS conversation_replies,
        SUM(CASE WHEN kind = 'trends' AND json_type(safe_body, '$.trends') = 'array'
          THEN json_array_length(safe_body, '$.trends') ELSE 0 END) AS trends_items
      FROM entries GROUP BY kind ORDER BY kind
    `).all() as unknown as CacheGroupStats[];
    const times = groups.flatMap(group => [group.oldest_fetched_at, group.newest_fetched_at])
      .filter((value): value is number => value !== null);
    const files = [fileSize(path, "database"), fileSize(path + "-wal", "wal"), fileSize(path + "-shm", "shm")];
    const stats = {
      observed_at: new Date().toISOString(),
      summary: {
        entries: groups.reduce((sum, group) => sum + group.entries, 0),
        json_bytes: groups.reduce((sum, group) => sum + group.json_bytes, 0),
        oldest_fetched_at_utc: iso(times.length ? Math.min(...times) : null),
        newest_fetched_at_utc: iso(times.length ? Math.max(...times) : null),
      },
      groups,
      files,
      total_file_bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    };
    database.exec("ROLLBACK");
    return stats;
  } finally {
    database.close();
  }
}
