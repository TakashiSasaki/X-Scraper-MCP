#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer } from "node:http";
import { z } from "zod";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import Tesseract from "tesseract.js";

import { FxTwitterClient } from "./api.js";
import { SqliteCache, formatCacheInfo, type CacheInfo } from "./cache.js";
import { performance } from "node:perf_hooks";
import { attachResponseCapture, describeMessage, getClientIp, readJsonBody, scanResponses } from "./callLog.js";
import { serverVersion } from "./version.js";
import type { FxTweetAuthor, FxTweet, FxArticle, FxArticleEntity } from "./types.js";

const VERSION = serverVersion();
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(VERSION);
  process.exit(0);
}
const cache = new SqliteCache();
const api = new FxTwitterClient(cache);
process.on("exit", () => cache.close());

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Extract tweet ID and optional username from various X/Twitter URL formats.
 * Supports: x.com, twitter.com, fxtwitter.com, vxtwitter.com, fixvx.com
 */
function parseTweetUrl(input: string): { username: string; tweetId: string } | null {
  // If it's just a numeric ID
  if (/^\d+$/.test(input.trim())) {
    return { username: "i", tweetId: input.trim() };
  }

  const patterns = [
    /(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixvx\.com)\/(\w+)\/status\/(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = input.match(pattern);
    if (match) {
      return { username: match[1], tweetId: match[2] };
    }
  }
  return null;
}

/**
 * Extract username from various X/Twitter profile URL formats.
 */
function parseUserUrl(input: string): string | null {
  input = input.trim();
  // If it starts with @, strip it
  if (input.startsWith("@")) return input.slice(1);

  // If it's just a plain username (no slashes, no dots)
  if (/^\w+$/.test(input.trim())) return input.trim();

  const match = input.match(
    /(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com|fxtwitter\.com)\/(\w+)\/?$/i
  );
  return match ? match[1] : null;
}

const fetchTweet = (username: string, tweetId: string, refresh = false) => api.fetchTweet(username, tweetId, refresh);
const fetchUser = (username: string, refresh = false) => api.fetchUser(username, refresh);

/**
 * Fetch the syndication embed timeline for a user and extract tweet IDs
 * that belong to a given conversation. This is the only free way to discover
 * child tweets in a thread without Twitter API v2 access.
 */
async function fetchThreadChildrenViaSyndication(
  screenName: string,
  conversationRootId: string
): Promise<string[]> {
  try {
    const url = `https://syndication.twitter.com/srv/timeline-profile/screen-name/${screenName}`;
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    });
    if (!res.ok) return [];
    const html = await res.text();

    // Extract tweet IDs from the timeline HTML — they appear in data-tweet-id or /status/ID patterns
    const idPattern = /\/status\/(\d+)/g;
    const foundIds = new Set<string>();
    let match;
    while ((match = idPattern.exec(html)) !== null) {
      foundIds.add(match[1]);
    }

    // Also try data-tweet-id attributes
    const dataPattern = /data-tweet-id="(\d+)"/g;
    while ((match = dataPattern.exec(html)) !== null) {
      foundIds.add(match[1]);
    }

    // Filter: only return IDs that are newer than the conversation root
    // (thread children are always posted after the root)
    const rootBigInt = BigInt(conversationRootId);
    return Array.from(foundIds)
      .filter((id) => BigInt(id) > rootBigInt)
      .sort((a, b) => {
        const diff = BigInt(a) - BigInt(b);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });
  } catch {
    return [];
  }
}

/**
 * Parse multiple URLs/IDs from a string (comma, newline, or space separated).
 */
function parseMultipleUrls(input: string): Array<{ username: string; tweetId: string }> {
  const results: Array<{ username: string; tweetId: string }> = [];
  // Split on commas, newlines, or spaces (but not spaces within URLs)
  const parts = input.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    // Each part might have spaces around it or be a full URL
    const tokens = part.split(/\s+/);
    for (const token of tokens) {
      const parsed = parseTweetUrl(token);
      if (parsed) results.push(parsed);
    }
  }
  return results;
}

function formatNumber(n: number | null | undefined): string {
  if (n == null) return "N/A";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toString();
}

/**
 * Convert Draft.js article blocks into clean markdown.
 */
function formatArticle(article: FxArticle): string {
  const parts: string[] = [];

  parts.push(`# ${article.title}`);
  parts.push("");

  if (article.cover_media?.media_info?.original_img_url) {
    parts.push(`![Cover](${article.cover_media.media_info.original_img_url})`);
    parts.push("");
  }

  if (!article.content?.blocks) {
    // Fallback to preview_text if no blocks
    if (article.preview_text) {
      parts.push(article.preview_text);
    }
    return parts.join("\n");
  }

  // Build a media ID → URL lookup from media_entities
  const mediaUrlMap = new Map<string, string>();
  if (article.media_entities) {
    for (const me of article.media_entities) {
      if (me.media_info?.original_img_url) {
        mediaUrlMap.set(me.media_id, me.media_info.original_img_url);
      }
    }
  }

  // Build entity key → entity lookup
  const entityMap = new Map<string, FxArticleEntity["value"]>();
  if (article.content.entityMap) {
    for (const ent of article.content.entityMap) {
      entityMap.set(ent.key, ent.value);
    }
  }

  for (const block of article.content.blocks) {
    let text = block.text;

    // Apply inline styles (bold, italic)
    if (block.inlineStyleRanges.length > 0 && text.trim()) {
      // Sort ranges by offset descending so we can insert markers without shifting indices
      const sortedRanges = [...block.inlineStyleRanges].sort((a, b) => b.offset - a.offset);
      const chars = [...text];
      for (const range of sortedRanges) {
        const start = range.offset;
        const end = range.offset + range.length;
        if (range.style === "Bold" || range.style === "BOLD") {
          chars.splice(end, 0, "**");
          chars.splice(start, 0, "**");
        } else if (range.style === "Italic" || range.style === "ITALIC") {
          chars.splice(end, 0, "*");
          chars.splice(start, 0, "*");
        }
      }
      text = chars.join("");
    }

    switch (block.type) {
      case "header-one":
        parts.push(`## ${text}`);
        parts.push("");
        break;
      case "header-two":
        parts.push(`### ${text}`);
        parts.push("");
        break;
      case "header-three":
        parts.push(`#### ${text}`);
        parts.push("");
        break;
      case "blockquote":
        parts.push(`> ${text}`);
        parts.push("");
        break;
      case "ordered-list-item":
        parts.push(`1. ${text}`);
        break;
      case "unordered-list-item":
        parts.push(`- ${text}`);
        break;
      case "atomic":
        // Atomic blocks contain media references via entityRanges
        for (const er of block.entityRanges) {
          const entity = entityMap.get(String(er.key));
          if (entity?.type === "MEDIA" && entity.data.mediaItems) {
            for (const mi of entity.data.mediaItems) {
              const imgUrl = mediaUrlMap.get(mi.mediaId);
              if (imgUrl) {
                parts.push(`![Image](${imgUrl})`);
                parts.push("");
              }
            }
          } else if (entity?.type === "LINK" && entity.data.url) {
            parts.push(`[Link](${entity.data.url})`);
            parts.push("");
          }
        }
        break;
      default:
        // "unstyled" — regular paragraph
        if (text.trim()) {
          parts.push(text);
          parts.push("");
        }
        break;
    }
  }

  return parts.join("\n");
}

/**
 * Extract embedded URLs from raw_text facets.
 */
function extractUrls(tweet: FxTweet): Array<{ display: string; url: string }> {
  const urls: Array<{ display: string; url: string }> = [];
  if (tweet.raw_text?.facets) {
    for (const facet of tweet.raw_text.facets) {
      if (facet.type === "url" && facet.replacement) {
        urls.push({ display: facet.display, url: facet.replacement });
      }
    }
  }
  return urls;
}

function formatTweet(tweet: FxTweet, index?: number): string {
  const parts: string[] = [];

  // If this is an article tweet, format the article
  if (tweet.article?.content) {
    parts.push(`### Article by @${tweet.author.screen_name} (${tweet.author.name})`);
    parts.push("");
    parts.push(formatArticle(tweet.article));
    parts.push("");

    // Engagement
    const stats = [
      `${formatNumber(tweet.likes)} likes`,
      `${formatNumber(tweet.retweets)} retweets`,
      `${formatNumber(tweet.replies)} replies`,
      `${formatNumber(tweet.views)} views`,
    ].join(" · ");
    parts.push(`*${stats}*`);
    parts.push(`*${tweet.created_at}*`);
    parts.push(`*URL: ${tweet.url}*`);
    return parts.join("\n");
  }

  // Header
  const prefix = index != null ? `### Tweet ${index + 1}` : `### Tweet`;
  parts.push(`${prefix} by @${tweet.author.screen_name} (${tweet.author.name})`);
  parts.push("");

  // Text
  parts.push(tweet.text);
  parts.push("");

  // Embedded URLs (from raw_text facets, only if not already visible in text)
  const urls = extractUrls(tweet);
  const visibleUrls = urls.filter(u => !tweet.text.includes(u.url));
  if (visibleUrls.length > 0) {
    parts.push("**Links:**");
    for (const u of visibleUrls) {
      parts.push(`  - [${u.display}](${u.url})`);
    }
    parts.push("");
  }

  // Poll
  if (tweet.poll) {
    parts.push("**Poll:**");
    for (const choice of tweet.poll.choices) {
      const bar = "█".repeat(Math.round(choice.percentage / 5)) +
        "░".repeat(20 - Math.round(choice.percentage / 5));
      parts.push(`  ${bar} ${choice.percentage}% — ${choice.label} (${formatNumber(choice.count)})`);
    }
    parts.push(`  Total votes: ${formatNumber(tweet.poll.total_votes)}`);
    parts.push("");
  }

  // Media
  if (tweet.media) {
    if (tweet.media.photos?.length) {
      parts.push(`**Photos:** ${tweet.media.photos.length} image(s)`);
      for (const photo of tweet.media.photos) {
        parts.push(`  - ${photo.url} (${photo.width}x${photo.height})`);
      }
      parts.push("");
    }
    if (tweet.media.videos?.length) {
      parts.push(`**Videos:** ${tweet.media.videos.length} video(s)`);
      for (const video of tweet.media.videos) {
        parts.push(`  - ${video.type}: ${video.url}`);
      }
      parts.push("");
    }
  }

  // Quote tweet
  if (tweet.quote) {
    parts.push("**Quoted tweet:**");
    parts.push(`> @${tweet.quote.author.screen_name}: ${tweet.quote.text}`);
    parts.push("");
  }

  // Community note
  if (tweet.community_note) {
    parts.push(`**Community Note:** ${tweet.community_note.text}`);
    parts.push("");
  }

  // Engagement
  const stats = [
    `${formatNumber(tweet.likes)} likes`,
    `${formatNumber(tweet.retweets)} retweets`,
    `${formatNumber(tweet.replies)} replies`,
    `${formatNumber(tweet.views)} views`,
  ].join(" · ");
  parts.push(`*${stats}*`);

  // Timestamp
  parts.push(`*${tweet.created_at}*`);
  parts.push(`*Source: ${tweet.source}*`);
  parts.push(`*URL: ${tweet.url}*`);

  return parts.join("\n");
}

function formatUser(user: FxTweetAuthor): string {
  const parts: string[] = [];
  parts.push(`## @${user.screen_name} (${user.name})`);
  parts.push("");
  if (user.description) {
    parts.push(user.description);
    parts.push("");
  }
  if (user.location) parts.push(`**Location:** ${user.location}`);
  if (user.website) parts.push(`**Website:** ${user.website.display_url} (${user.website.url})`);
  parts.push(`**Joined:** ${user.joined}`);
  parts.push("");
  parts.push(`**Followers:** ${formatNumber(user.followers)} · **Following:** ${formatNumber(user.following)}`);
  parts.push(`**Tweets:** ${formatNumber(user.tweets)} · **Likes:** ${formatNumber(user.likes)}`);
  parts.push("");
  parts.push(`**Profile:** ${user.url}`);
  if (user.protected) parts.push("*This account is protected.*");
  return parts.join("\n");
}

// ── MCP Server ─────────────────────────────────────────────────────────────

function createServer(): McpServer {
  const server = new McpServer({
    name: "fxtwitter",
    version: VERSION,
  });
  registerTools(server);
  return server;
}

function registerTools(server: McpServer) {
  const READ_ONLY = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  };
// ── read_tweet ─────────────────────────────────────────────────────────────

server.tool(
  "read_tweet",
  "Fetch and display a single X/Twitter post. Accepts any URL format (x.com, twitter.com, fxtwitter.com) or just a tweet ID. Post data is saved without expiry; set refresh=true for current data.",
  {
    url: z.string().describe("X/Twitter URL or tweet ID (e.g. https://x.com/user/status/123 or just 123)"),
    refresh: z.boolean().optional().default(false).describe("Fetch upstream and replace saved data; otherwise reuse the persistent cache without expiry."),
  },
  READ_ONLY,
  async ({ url, refresh }) => {
    const parsed = parseTweetUrl(url);
    if (!parsed) {
      return {
        content: [{ type: "text" as const, text: `Could not parse tweet URL or ID: ${url}` }],
        isError: true,
      };
    }

    try {
      const data = await fetchTweet(parsed.username, parsed.tweetId, refresh);
      if (data.code !== 200 || !data.tweet) {
        return {
          content: [{ type: "text" as const, text: `FxTwitter API error: ${data.message} (code ${data.code})` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: formatTweet(data.tweet) + formatCacheInfo(data.cache) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error fetching tweet: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── read_thread ────────────────────────────────────────────────────────────

server.tool(
  "read_thread",
  `Unroll an X/Twitter thread into readable markdown.

USAGE MODES:
1. Single URL (any tweet in the thread) — walks up to the root, then tries to discover children via syndication timeline.
2. Multiple URLs — provide several tweet URLs from the thread (comma or newline separated). All will be fetched, deduped, and ordered chronologically. Best results when you include the LAST tweet URL.

Post data is saved without expiry; set refresh=true for current data. Thread child discovery is always requested live.

TIP: If you have the first tweet of a thread and it says "1/↓", try providing the URL of the LAST tweet in the thread for best results (the tool walks upward perfectly). You can also provide multiple URLs.`,
  {
    urls: z.string().describe(
      "One or more X/Twitter URLs or tweet IDs, separated by commas or newlines. " +
      "E.g. 'https://x.com/user/status/111, https://x.com/user/status/222' or just a single URL."
    ),
    max_tweets: z
      .number()
      .optional()
      .default(50)
      .describe("Maximum number of tweets to fetch (default 50, to avoid infinite loops)"),
    refresh: z.boolean().optional().default(false).describe("Refetch every post in this thread instead of reusing saved post data."),
  },
  READ_ONLY,
  async ({ urls, max_tweets, refresh }) => {
    const parsedUrls = parseMultipleUrls(urls);
    if (parsedUrls.length === 0) {
      return {
        content: [{ type: "text" as const, text: `Could not parse any tweet URLs from: ${urls}` }],
        isError: true,
      };
    }

    try {
      // Fetch all explicitly provided tweets
      const fetchedTweets = new Map<string, FxTweet & { cache: CacheInfo }>();

      for (const p of parsedUrls) {
        if (fetchedTweets.has(p.tweetId)) continue;
        try {
          const data = await fetchTweet(p.username, p.tweetId, refresh);
          if (data.code === 200 && data.tweet) {
            fetchedTweets.set(data.tweet.id, { ...data.tweet, cache: data.cache });
          }
        } catch {
          // Skip failed fetches
        }
      }

      if (fetchedTweets.size === 0) {
        return {
          content: [{ type: "text" as const, text: `Could not fetch any of the provided tweets.` }],
          isError: true,
        };
      }

      // Determine the author from the first successfully fetched tweet
      const firstTweet = fetchedTweets.values().next().value!;
      const authorScreenName = firstTweet.author.screen_name;

      // Walk UP from every fetched tweet to find ancestors
      for (const tweet of Array.from(fetchedTweets.values())) {
        let current = tweet;
        let safety = 0;
        while (current.replying_to_status && safety < max_tweets) {
          safety++;
          if (fetchedTweets.has(current.replying_to_status)) break; // already have it
          try {
            const parentData = await fetchTweet(
              current.replying_to || authorScreenName,
              current.replying_to_status,
              refresh,
            );
            if (parentData.code !== 200 || !parentData.tweet) break;
            // Only follow self-replies (same author = thread)
            if (parentData.tweet.author.screen_name.toLowerCase() !== authorScreenName.toLowerCase()) break;
            const parent = { ...parentData.tweet, cache: parentData.cache };
            fetchedTweets.set(parent.id, parent);
            current = parent;
          } catch {
            break;
          }
        }
      }

      // Step 3: Try to discover thread children via syndication timeline
      // Find the root tweet (earliest by ID)
      const allTweetsSorted = Array.from(fetchedTweets.values()).sort((a, b) => {
        const diff = BigInt(a.id) - BigInt(b.id);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });
      const rootTweet = allTweetsSorted[0];

      let syndicationUsed = false;
      const candidateIds = await fetchThreadChildrenViaSyndication(
        authorScreenName,
        rootTweet.id
      );

      if (candidateIds.length > 0) {
        syndicationUsed = true;
        for (const candidateId of candidateIds) {
          if (fetchedTweets.has(candidateId)) continue;
          if (fetchedTweets.size >= max_tweets) break;
          try {
            const data = await fetchTweet(authorScreenName, candidateId, refresh);
            if (data.code !== 200 || !data.tweet) continue;
            // Must be same author
            if (data.tweet.author.screen_name.toLowerCase() !== authorScreenName.toLowerCase()) continue;
            // Must be a reply to something already in our thread (self-reply chain)
            if (data.tweet.replying_to_status && fetchedTweets.has(data.tweet.replying_to_status)) {
              fetchedTweets.set(data.tweet.id, { ...data.tweet, cache: data.cache });
            }
          } catch {
            continue;
          }
        }
      }

      // Build final sorted thread
      const threadTweets = Array.from(fetchedTweets.values()).sort((a, b) => {
        const diff = BigInt(a.id) - BigInt(b.id);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });

      if (threadTweets.length === 1) {
        const tweet = threadTweets[0];
        const hint = tweet.replying_to_status
          ? ""
          : tweet.replies > 0
          ? `\n\n💡 **Tip:** This looks like the first tweet of a thread (${tweet.replies} replies). To unroll the full thread, provide the URL of the **last** tweet in the thread, or multiple tweet URLs from the thread.`
          : "";
        return {
          content: [{
            type: "text" as const,
            text: `# Single Tweet\n\n${formatTweet(tweet)}${hint}${formatCacheInfo(tweet.cache)}`,
          }],
        };
      }

      // Format the thread
      const parts: string[] = [];
      parts.push(`# Thread by @${authorScreenName} (${threadTweets.length} tweets)`);
      parts.push(`*Unrolled from ${parsedUrls.length} provided URL(s)*`);
      parts.push("");
      parts.push("---");
      parts.push("");

      for (let i = 0; i < threadTweets.length; i++) {
        parts.push(formatTweet(threadTweets[i], i) + formatCacheInfo(threadTweets[i].cache));
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      // Summary stats
      const totalLikes = threadTweets.reduce((sum, t) => sum + t.likes, 0);
      const totalRetweets = threadTweets.reduce((sum, t) => sum + t.retweets, 0);
      parts.push(`**Thread stats:** ${threadTweets.length} tweets · ${formatNumber(totalLikes)} total likes · ${formatNumber(totalRetweets)} total retweets`);

      if (syndicationUsed) {
        parts.push("");
        parts.push("*Thread children discovered via syndication timeline.*");
      }

      return {
        content: [{ type: "text" as const, text: parts.join("\n") }],
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error unrolling thread: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── read_user ──────────────────────────────────────────────────────────────

server.tool(
  "read_user",
  "Fetch an X/Twitter user profile. Accepts a URL, @handle, or plain username. Profiles are saved without expiry; set refresh=true for current data.",
  {
    user: z.string().describe("X/Twitter profile URL, @handle, or username"),
    refresh: z.boolean().optional().default(false).describe("Fetch the current profile instead of the saved profile without expiry."),
  },
  READ_ONLY,
  async ({ user, refresh }) => {
    const username = parseUserUrl(user);
    if (!username) {
      return {
        content: [{ type: "text" as const, text: `Could not parse username from: ${user}` }],
        isError: true,
      };
    }

    try {
      const data = await fetchUser(username, refresh);
      if (data.code !== 200 || !data.user) {
        return {
          content: [{ type: "text" as const, text: `FxTwitter API error: ${data.message} (code ${data.code})` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: formatUser(data.user) + formatCacheInfo(data.cache) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error fetching user: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── download_media ────────────────────────────────────────────────────────

server.tool(
  "download_media",
  `Download media (images/videos) from a tweet to the local filesystem.

Returns an array of downloaded files with local paths, dimensions, and sizes.
Useful for archiving tweet media or feeding images into vision/OCR tools.

Naming convention: {tweet_id}_{index}.{ext}
Example: 1234567890_0.jpg, 1234567890_1.mp4`,
  {
    url: z.string().describe("X/Twitter URL or tweet ID"),
    output_dir: z.string().describe("Directory to save media files (will be created if it doesn't exist)"),
    media_type: z
      .enum(["images", "videos", "all"])
      .optional()
      .default("all")
      .describe("Which media types to download (default: all)"),
    refresh: z.boolean().optional().default(false).describe("Refresh the saved tweet metadata before downloading. Media files are always downloaded."),
  },
  READ_ONLY,
  async ({ url, output_dir, media_type, refresh }) => {
    const parsed = parseTweetUrl(url);
    if (!parsed) {
      return {
        content: [{ type: "text" as const, text: `Could not parse tweet URL or ID: ${url}` }],
        isError: true,
      };
    }

    try {
      const data = await fetchTweet(parsed.username, parsed.tweetId, refresh);
      if (data.code !== 200 || !data.tweet) {
        return {
          content: [{ type: "text" as const, text: `FxTwitter API error: ${data.message} (code ${data.code})` }],
          isError: true,
        };
      }

      const tweet = data.tweet;
      if (!tweet.media) {
        return {
          content: [{ type: "text" as const, text: `No media found in tweet ${tweet.id}` }],
        };
      }

      // Ensure output directory exists
      await mkdir(output_dir, { recursive: true });

      interface MediaItem {
        type: "photo" | "video";
        sourceUrl: string;
        width: number;
        height: number;
        thumbnailUrl?: string;
      }

      const items: MediaItem[] = [];

      if (media_type !== "videos" && tweet.media.photos?.length) {
        for (const photo of tweet.media.photos) {
          items.push({
            type: "photo",
            sourceUrl: photo.url,
            width: photo.width,
            height: photo.height,
          });
        }
      }

      if (media_type !== "images" && tweet.media.videos?.length) {
        for (const video of tweet.media.videos) {
          items.push({
            type: "video",
            sourceUrl: video.url,
            width: video.width,
            height: video.height,
            thumbnailUrl: video.thumbnail_url,
          });
        }
      }

      if (items.length === 0) {
        return {
          content: [{
            type: "text" as const,
            text: `No ${media_type === "all" ? "" : media_type + " "}media found in tweet ${tweet.id}`,
          }],
        };
      }

      const results: Array<{
        path: string;
        type: string;
        width: number;
        height: number;
        size: number;
        sourceUrl: string;
      }> = [];
      const errors: string[] = [];

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        try {
          const res = await fetch(item.sourceUrl);
          if (!res.ok) {
            errors.push(`Failed to download ${item.sourceUrl}: HTTP ${res.status}`);
            continue;
          }

          const buffer = Buffer.from(await res.arrayBuffer());

          // Determine extension from URL or content-type
          let ext = extname(new URL(item.sourceUrl).pathname).split("?")[0];
          if (!ext) {
            const ct = res.headers.get("content-type") || "";
            if (ct.includes("jpeg") || ct.includes("jpg")) ext = ".jpg";
            else if (ct.includes("png")) ext = ".png";
            else if (ct.includes("gif")) ext = ".gif";
            else if (ct.includes("webp")) ext = ".webp";
            else if (ct.includes("mp4")) ext = ".mp4";
            else ext = item.type === "photo" ? ".jpg" : ".mp4";
          }

          const filename = `${tweet.id}_${idx}${ext}`;
          const filepath = join(output_dir, filename);
          await writeFile(filepath, buffer);

          results.push({
            path: filepath,
            type: item.type,
            width: item.width,
            height: item.height,
            size: buffer.length,
            sourceUrl: item.sourceUrl,
          });
        } catch (err) {
          errors.push(`Error downloading ${item.sourceUrl}: ${err}`);
        }
      }

      // Format output
      const lines: string[] = [];
      lines.push(`## Media Downloaded from Tweet ${tweet.id}`);
      lines.push(`**Author:** @${tweet.author.screen_name}`);
      lines.push("");

      if (results.length > 0) {
        lines.push(`**${results.length} file(s) saved to** \`${output_dir}\`\n`);
        for (const r of results) {
          const sizeStr = r.size >= 1_000_000
            ? `${(r.size / 1_000_000).toFixed(1)}MB`
            : `${(r.size / 1_000).toFixed(0)}KB`;
          lines.push(`- **${r.path}**`);
          lines.push(`  ${r.type} · ${r.width}×${r.height} · ${sizeStr}`);
        }
      }

      if (errors.length > 0) {
        lines.push("");
        lines.push(`**Errors (${errors.length}):**`);
        for (const e of errors) {
          lines.push(`- ${e}`);
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error downloading media: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── analyze_media ─────────────────────────────────────────────────────────

server.tool(
  "analyze_media",
  `Extract text from an image using OCR (Tesseract.js).

Accepts a local file path (from download_media) or an image URL.
Returns extracted text content. Best for text-heavy images like
paper screenshots, code snippets, diagrams with labels, and charts.

For URLs, the image is fetched and processed in memory without saving to disk.`,
  {
    image: z
      .string()
      .describe(
        "Local file path to an image (from download_media), or an image URL (https://...)"
      ),
    lang: z
      .string()
      .optional()
      .default("eng")
      .describe(
        "Tesseract language code (default: eng). Examples: eng, fra, deu, spa, chi_sim, jpn"
      ),
  },
  READ_ONLY,
  async ({ image, lang }) => {
    try {
      let imageInput: string | Buffer;

      if (image.startsWith("http://") || image.startsWith("https://")) {
        // Fetch image from URL
        const res = await fetch(image);
        if (!res.ok) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Failed to fetch image: HTTP ${res.status} ${res.statusText}`,
              },
            ],
            isError: true,
          };
        }
        imageInput = Buffer.from(await res.arrayBuffer());
      } else {
        // Read local file
        try {
          imageInput = await readFile(image);
        } catch (err) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Could not read file: ${image}\n${err}`,
              },
            ],
            isError: true,
          };
        }
      }

      const {
        data: { text, confidence },
      } = await Tesseract.recognize(imageInput, lang);

      const trimmedText = text.trim();

      if (!trimmedText) {
        return {
          content: [
            {
              type: "text" as const,
              text: `## OCR Result\n\n**Source:** \`${image}\`\n**Language:** ${lang}\n**Confidence:** ${confidence?.toFixed(1) ?? "N/A"}%\n\nNo text detected in this image.`,
            },
          ],
        };
      }

      const lines: string[] = [];
      lines.push(`## OCR Result`);
      lines.push("");
      lines.push(`**Source:** \`${image}\``);
      lines.push(`**Language:** ${lang}`);
      lines.push(`**Confidence:** ${confidence?.toFixed(1) ?? "N/A"}%`);
      lines.push(`**Characters:** ${trimmedText.length}`);
      lines.push("");
      lines.push("### Extracted Text");
      lines.push("");
      lines.push("```");
      lines.push(trimmedText);
      lines.push("```");

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (err) {
      return {
        content: [
          { type: "text" as const, text: `Error analyzing media: ${err}` },
        ],
        isError: true,
      };
    }
  }
);

} // end registerTools

// ── Start Server ───────────────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  let transport = "stdio";
  let host = "127.0.0.1";
  let port = 8782;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--transport" && i + 1 < args.length) {
      transport = args[++i];
    } else if (args[i] === "--host" && i + 1 < args.length) {
      host = args[++i];
    } else if (args[i] === "--port" && i + 1 < args.length) {
      port = parseInt(args[++i], 10);
    }
  }
  return { transport, host, port };
}

async function main() {
  const { transport, host, port } = parseArgs();

  if (transport === "streamable-http" || transport === "http") {
    const httpServer = createHttpServer(async (req, res) => {
      try {
        if (req.url === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", server: "fxtwitter", version: VERSION, mcp_path: "/mcp" }));
          return;
        }
        if (req.method === "HEAD" && (req.url === "/mcp" || req.url?.startsWith("/mcp?"))) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end();
          return;
        }
        if (req.url === "/mcp" || req.url?.startsWith("/mcp?")) {
          const start = performance.now();
          const client = getClientIp(req);
          const mcpServer = createServer();
          const httpTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });

          if (req.method === "POST") {
            const { parsed } = await readJsonBody(req);
            const batch = Array.isArray(parsed) ? parsed : [parsed];
            const infos = batch.filter((m) => m !== undefined).map(describeMessage);
            if (infos.length === 0) {
              infos.push({ method: "invalid_payload", id: null });
            }
            const wantedIds = new Set(infos.filter((i) => i.id !== null && i.id !== undefined).map((i) => i.id));
            const capture = attachResponseCapture(res);

            let logged = false;
            const logOutcome = () => {
              if (logged) return;
              logged = true;
              const elapsedMs = Math.round(performance.now() - start);
              const outcomes = scanResponses(capture.getCapturedText(), wantedIds);
              for (const info of infos) {
                const outcome =
                  outcomes.get(info.id) ??
                  (info.id === null || info.id === undefined
                    ? "accepted"
                    : res.statusCode >= 400
                      ? "http_error"
                      : "n/a");
                console.error(
                  `mcp_call ${JSON.stringify({ ...info, http: res.statusCode, outcome, ms: elapsedMs, client })}`
                );
              }
            };
            res.on("finish", logOutcome);
            res.on("close", logOutcome);

            await mcpServer.connect(httpTransport);
            await httpTransport.handleRequest(req, res, parsed);
            res.on("close", () => {
              httpTransport.close().catch(() => {});
              mcpServer.close().catch(() => {});
            });
            return;
          }

          if (req.method === "GET") {
            let logged = false;
            const logOutcome = () => {
              if (logged) return;
              logged = true;
              const elapsedMs = Math.round(performance.now() - start);
              console.error(
                `mcp_call ${JSON.stringify({ method: "sse_connect", id: null, http: res.statusCode, outcome: "closed", ms: elapsedMs, client })}`
              );
            };
            res.on("finish", logOutcome);
            res.on("close", logOutcome);

            await mcpServer.connect(httpTransport);
            await httpTransport.handleRequest(req, res);
            res.on("close", () => {
              httpTransport.close().catch(() => {});
              mcpServer.close().catch(() => {});
            });
            return;
          }

          await mcpServer.connect(httpTransport);
          await httpTransport.handleRequest(req, res);
          res.on("close", () => {
            httpTransport.close().catch(() => {});
            mcpServer.close().catch(() => {});
          });
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      } catch (err) {
        console.error("HTTP error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: String(err) }));
        }
      }
    });

    httpServer.listen(port, host, () => {
      console.error(`FxTwitter MCP server ${VERSION} listening on http://${host}:${port}/mcp; SQLite cache ${cache.enabled ? cache.path : "unavailable"}`);
    });
    return;
  }

  const server = createServer();
  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
  console.error(`FxTwitter MCP server ${VERSION} running on stdio; SQLite cache ${cache.enabled ? cache.path : "unavailable"}; no expiry`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
