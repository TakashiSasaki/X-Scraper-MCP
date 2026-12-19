#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer } from "node:http";
import { z } from "zod";
import { mkdir, writeFile, readFile, access } from "node:fs/promises";
import { isAbsolute, join, extname, dirname, basename, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import Tesseract from "tesseract.js";

import { FxTwitterClient } from "./api.js";
import { SqliteCache, formatCacheInfo, type CacheInfo } from "./cache.js";
import { performance } from "node:perf_hooks";
import { attachResponseCapture, describeMessage, readJsonBody, sanitizeErrorMessage, scanResponses, scanResponsesDetailed, wrapTransportWithLogging } from "./callLog.js";
import { handleModernHttpPost, LEGACY_PROTOCOL_VERSIONS, MCP_PROTOCOL_VERSION_HEADER, registerDiscoverHandler, shouldHandleModernHttp, wrapTransportWithModernProtocol } from "./modernProtocol.js";
import { serverVersion } from "./version.js";
import { readCacheStatistics } from "./cacheStats.js";
import type { FxTweetAuthor, FxTweet, FxArticle, FxArticleEntity, FxConversationResponse } from "./types.js";

const VERSION = serverVersion();
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(VERSION);
  process.exit(0);
}
function getTesseractWorkerOptions(): { workerPath?: string; cachePath: string } {
  const xdgCacheHome = process.env.XDG_CACHE_HOME?.trim();
  const explicitCachePath = process.env.X_SCRAPER_OCR_CACHE_DIR?.trim();
  if (explicitCachePath && !isAbsolute(explicitCachePath)) {
    throw new Error("X_SCRAPER_OCR_CACHE_DIR must be an absolute path");
  }
  if (!explicitCachePath && xdgCacheHome && !isAbsolute(xdgCacheHome)) {
    throw new Error("XDG_CACHE_HOME must be an absolute path");
  }
  const cacheRoot = xdgCacheHome || join(homedir(), ".cache");
  const cachePath = resolve(explicitCachePath || join(cacheRoot, "x-scraper-mcp", "tesseract"));
  const relativeCachePath = relative(resolve(process.cwd()), cachePath);
  const cacheInsideApp = relativeCachePath === ""
    || (relativeCachePath !== ".." && !relativeCachePath.startsWith(`..${sep}`) && !isAbsolute(relativeCachePath));
  if (cacheInsideApp) {
    throw new Error("Tesseract OCR cache must be outside the application release directory");
  }
  try {
    const entryFile = process.argv[1] || join(process.cwd(), "package.json");
    const req = createRequire(entryFile);
    const tessPkg = req.resolve("tesseract.js");
    const workerPath = join(dirname(tessPkg), "worker-script", "node", "index.js");
    return { workerPath, cachePath };
  } catch {
    return { cachePath };
  }
}

const cache = new SqliteCache();
const api = new FxTwitterClient(cache);
process.on("exit", () => cache.close());

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Extract tweet ID and optional username from various X/Twitter URL formats.
 * Supports: x.com, twitter.com, fxtwitter.com, vxtwitter.com, fixvx.com
 */
function parseTweetUrl(input: string): { username: string; tweetId: string; photoIndex?: number } | null {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim().replace(/^["'<(\[]+|["'>)\]]+$/g, "");
  // If it's just a numeric ID
  if (/^\d+$/.test(trimmed)) {
    return { username: "i", tweetId: trimmed };
  }

  const patterns = [
    /(?:https?:\/\/)?(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixvx\.com)\/(?:(?:i\/web|i)\/status|(\w+)\/status)\/(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match) {
      const photoMatch = trimmed.match(/\/photo\/(\d+)/i);
      const photoIndex = photoMatch ? parseInt(photoMatch[1], 10) - 1 : undefined;
      return { username: match[1] || "i", tweetId: match[2], photoIndex };
    }
  }
  return null;
}

interface InlineImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

async function fetchImageContent(
  url: string,
  maxBytes = 8 * 1024 * 1024
): Promise<InlineImageContent | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) return null;
    const buffer = Buffer.from(arrayBuffer);
    let mimeType = res.headers.get("content-type") || "";
    mimeType = mimeType.split(";")[0].trim().toLowerCase();
    if (!mimeType.startsWith("image/")) {
      const ext = extname(new URL(url).pathname).split("?")[0].toLowerCase();
      if (ext === ".jpg" || ext === ".jpeg") mimeType = "image/jpeg";
      else if (ext === ".png") mimeType = "image/png";
      else if (ext === ".webp") mimeType = "image/webp";
      else if (ext === ".gif") mimeType = "image/gif";
      else mimeType = "image/jpeg";
    }
    return {
      type: "image",
      data: buffer.toString("base64"),
      mimeType,
    };
  } catch {
    return null;
  }
}

function extractMediaUrls(tweet: FxTweet): string[] {
  const urls: string[] = [];
  if (tweet.media?.photos?.length) {
    for (const photo of tweet.media.photos) {
      if (photo.url && !urls.includes(photo.url)) {
        urls.push(photo.url);
      }
    }
  }
  if (tweet.media?.videos?.length) {
    for (const video of tweet.media.videos) {
      if (video.thumbnail_url && !urls.includes(video.thumbnail_url)) {
        urls.push(video.thumbnail_url);
      }
    }
  }
  return urls;
}

async function fetchImagesForTweets(
  tweets: FxTweet[],
  maxImages = 6
): Promise<InlineImageContent[]> {
  const images: InlineImageContent[] = [];
  for (const tweet of tweets) {
    const urls = extractMediaUrls(tweet);
    for (const url of urls) {
      if (images.length >= maxImages) return images;
      const img = await fetchImageContent(url);
      if (img) images.push(img);
    }
  }
  return images;
}

function getReplyingTo(tweet: any): { screenName: string | null; statusId: string | null } {
  let screenName: string | null = null;
  let statusId: string | null = typeof tweet.replying_to_status === "string" ? tweet.replying_to_status : null;

  if (typeof tweet.replying_to === "string") {
    screenName = tweet.replying_to;
  } else if (tweet.replying_to && typeof tweet.replying_to === "object") {
    if (typeof tweet.replying_to.screen_name === "string") {
      screenName = tweet.replying_to.screen_name;
    }
    if (!statusId && typeof tweet.replying_to.status === "string") {
      statusId = tweet.replying_to.status;
    }
  }
  return { screenName, statusId };
}

/**
 * Deterministically separate an unrolled author's thread from community replies
 * across status, thread, and replies arrays returned by FxTwitter /2/conversation/:id.
 */
function partitionConversation(data: FxConversationResponse): {
  authorPosts: FxTweet[];
  communityReplies: FxTweet[];
  authorScreenName: string;
} {
  const authorScreenName = (data.author?.screen_name || data.status?.author.screen_name || "").toLowerCase();
  const authorPosts: FxTweet[] = [];
  const seenAuthorIds = new Set<string>();

  const baseThread = data.thread && data.thread.length > 0 ? data.thread : (data.status ? [data.status] : []);
  for (const t of baseThread) {
    if (!seenAuthorIds.has(t.id)) {
      authorPosts.push(t);
      seenAuthorIds.add(t.id);
    }
  }

  const rawReplies = data.replies || [];
  const communityReplies: FxTweet[] = [];

  for (const r of rawReplies) {
    const isAuthor = r.author?.screen_name?.toLowerCase() === authorScreenName;
    const replyInfo = getReplyingTo(r);
    const isThreadContinuation =
      isAuthor &&
      ((data.status && replyInfo.statusId === data.status.id) ||
        (replyInfo.statusId && seenAuthorIds.has(replyInfo.statusId)) ||
        replyInfo.screenName?.toLowerCase() === authorScreenName ||
        !replyInfo.screenName);

    if (isThreadContinuation) {
      if (!seenAuthorIds.has(r.id)) {
        authorPosts.push(r);
        seenAuthorIds.add(r.id);
      }
    } else {
      communityReplies.push(r);
    }
  }

  // Chronologically order author posts
  authorPosts.sort((a, b) => {
    const diff = BigInt(a.id) - BigInt(b.id);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  });

  return { authorPosts, communityReplies, authorScreenName };
}


/**
 * Extract username from various X/Twitter profile URL formats.
 */
function parseUserUrl(input: string): string | null {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim().replace(/^["'<(\[]+|["'>)\]]+$/g, "");
  // If it starts with @, strip it
  if (trimmed.startsWith("@")) return trimmed.slice(1);

  // If it's just a plain username (no slashes, no dots)
  if (/^\w+$/.test(trimmed)) return trimmed;

  const match = trimmed.match(
    /(?:https?:\/\/)?(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com|fxtwitter\.com)\/(\w+)(?:[?#/].*)?$/i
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
      `${formatNumber(tweet.retweets ?? (tweet as any).reposts ?? 0)} retweets`,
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
        const thumb = video.thumbnail_url ? ` (thumbnail: ${video.thumbnail_url})` : "";
        parts.push(`  - ${video.type}: ${video.url}${thumb}`);
      }
      parts.push("");
    }
  }

  // Quote tweet
  if (tweet.quote) {
    parts.push("**Quoted tweet:**");
    const quoteAuthor = tweet.quote.author
      ? `@${tweet.quote.author.screen_name} (${tweet.quote.author.name})`
      : "Unknown author";
    parts.push(`> ${quoteAuthor}:`);
    for (const qLine of tweet.quote.text.split("\n")) {
      parts.push(`> ${qLine}`);
    }
    const quoteUrl = tweet.quote.url || (tweet.quote.author && tweet.quote.id ? `https://x.com/${tweet.quote.author.screen_name}/status/${tweet.quote.id}` : undefined);
    const quoteMeta: string[] = [];
    if (quoteUrl) quoteMeta.push(`[Post URL](${quoteUrl})`);
    if (tweet.quote.id) quoteMeta.push(`ID: \`${tweet.quote.id}\``);
    if (tweet.quote.created_at) quoteMeta.push(tweet.quote.created_at);
    if (quoteMeta.length > 0) {
      parts.push(`> *${quoteMeta.join(" · ")}*`);
    }
    if (tweet.quote.media) {
      const qMedia: string[] = [];
      if (tweet.quote.media.photos?.length) {
        tweet.quote.media.photos.forEach((p, i) => {
          qMedia.push(`[Photo ${i + 1}](${p.url}) (${p.width}x${p.height})`);
        });
      }
      if (tweet.quote.media.videos?.length) {
        tweet.quote.media.videos.forEach((v, i) => {
          qMedia.push(`[Video ${i + 1}](${v.url || v.thumbnail_url})`);
        });
      }
      if (qMedia.length > 0) {
        parts.push(`> **Media:** ${qMedia.join(", ")}`);
      }
    }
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
    `${formatNumber(tweet.retweets ?? (tweet as any).reposts ?? 0)} retweets`,
    `${formatNumber(tweet.replies)} replies`,
    `${formatNumber(tweet.views)} views`,
  ].join(" · ");
  parts.push(`*${stats}*`);

  // Timestamp
  parts.push(`*${tweet.created_at}*`);
  if (tweet.source && tweet.source !== "undefined") {
    parts.push(`*Source: ${tweet.source}*`);
  }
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

const SERVER_INFO = {
  name: "x-scraper",
  version: VERSION,
  icons: [{"src": "https://x-scraper.moukaeritai.work/icons/icon-512.png?v=ec42466d96d1", "mimeType": "image/png", "sizes": ["512x512"]}, {"src": "https://x-scraper.moukaeritai.work/favicon.svg?v=ec42466d96d1", "mimeType": "image/svg+xml", "sizes": ["any"]}],
};

function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerTools(server);
  registerDiscoverHandler(server, { serverInfo: SERVER_INFO });
  return server;
}

function registerTools(server: McpServer) {
  const READ_ONLY = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  };
function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return undefined;
}

function tweetHasMedia(tweet: FxTweet | undefined): boolean {
  if (!tweet?.media) return false;
  return (tweet.media.photos?.length ?? 0) + (tweet.media.videos?.length ?? 0) > 0;
}

function buildStructuredMeta(
  cache: CacheInfo | undefined,
  opts: {
    returned_count: number;
    total_count: number;
    truncated?: boolean;
    has_media?: boolean;
    author_post_count?: number;
    reply_returned_count?: number;
    reply_total_count?: number;
  }
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    retrieved_at: cache ? new Date(cache.fetchedAt).toISOString() : new Date().toISOString(),
    cache_status: cache?.cached ? "HIT" : "MISS",
    returned_count: opts.returned_count,
    total_count: opts.total_count,
    truncated: opts.truncated ?? opts.returned_count < opts.total_count,
    has_media: opts.has_media ?? false,
  };
  if (opts.author_post_count !== undefined) out.author_post_count = opts.author_post_count;
  if (opts.reply_returned_count !== undefined) out.reply_returned_count = opts.reply_returned_count;
  if (opts.reply_total_count !== undefined) out.reply_total_count = opts.reply_total_count;
  return out;
}

// ── read_tweet ─────────────────────────────────────────────────────────────

server.tool(
  "read_tweet",
  "Fetch and display a single X/Twitter post. Accepts any URL format (x.com, twitter.com) or just a tweet ID. Post data is saved without expiry; set refresh=true for current data.",
  {
    url: z.string().optional().describe("X/Twitter URL or tweet ID (e.g. https://x.com/user/status/123 or just 123)"),
    url_or_id: z.string().optional().describe("Alias for url (URL or tweet ID)"),
    tweet_id: z.string().optional().describe("Alias for url (tweet ID or URL)"),
    id: z.string().optional().describe("Alias for url (tweet ID)"),
    refresh: z.boolean().optional().default(false).describe("Fetch upstream and replace saved data; otherwise reuse the persistent cache without expiry."),
    include_media: z.boolean().optional().default(false).describe("If true, fetch and return inline image blocks for tweet photos so multimodal models can view them directly."),
  },
  READ_ONLY,
  async ({ url, url_or_id, tweet_id, id, refresh, include_media }) => {
    const targetUrl = firstNonEmpty(url, url_or_id, tweet_id, id);
    if (!targetUrl) {
      return {
        content: [{ type: "text" as const, text: "Please provide an X/Twitter post URL or tweet ID via 'url'." }],
        isError: true,
      };
    }
    const parsed = parseTweetUrl(targetUrl);
    if (!parsed) {
      return {
        content: [{ type: "text" as const, text: `Could not parse tweet URL or ID: ${targetUrl}` }],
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

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [
        { type: "text" as const, text: formatTweet(data.tweet) + formatCacheInfo(data.cache, data.tweet.created_timestamp) },
      ];

      if (include_media) {
        const images = await fetchImagesForTweets([data.tweet], 4);
        content.push(...images);
      }

      return {
        content,
        structuredContent: buildStructuredMeta(data.cache, {
          returned_count: 1,
          total_count: 1,
          truncated: false,
          has_media: tweetHasMedia(data.tweet),
        }),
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

Accepts any tweet URL or ID in the thread (first tweet, intermediate tweet, or last tweet).
Automatically walks upward to find ancestors and downward via the conversation tree to discover the author's self-replies.
Multiple URLs (comma or newline separated) can also be supplied.

Post data is saved without expiry; set refresh=true for current data.
Use include_media=true to return inline image blocks for photos and video thumbnails across the unrolled thread.`,
  {
    urls: z.string().optional().describe(
      "One or more X/Twitter URLs or tweet IDs, separated by commas or newlines. " +
      "E.g. 'https://x.com/user/status/111, https://x.com/user/status/222' or just a single URL."
    ),
    url: z.string().optional().describe("Alias for urls (single URL or tweet ID)"),
    max_tweets: z
      .number()
      .optional()
      .default(50)
      .describe("Maximum number of tweets to fetch (default 50, to avoid infinite loops)"),
    include_media: z.boolean().optional().default(false).describe("If true, fetch and return inline image blocks for photos and video thumbnails in the thread (up to 8 images)."),
    refresh: z.boolean().optional().default(false).describe("Refetch every post in this thread instead of reusing saved post data."),
  },
  READ_ONLY,
  async ({ urls, url, max_tweets, include_media, refresh }) => {
    const targetUrls = firstNonEmpty(urls, url);
    if (!targetUrls) {
      return {
        content: [{ type: "text" as const, text: "Please provide one or more tweet URLs or IDs via 'urls'." }],
        isError: true,
      };
    }
    const parsedUrls = parseMultipleUrls(targetUrls);
    if (parsedUrls.length === 0) {
      return {
        content: [{ type: "text" as const, text: `Could not parse any tweet URLs from: ${targetUrls}` }],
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
        let currentReply = getReplyingTo(current);
        while (currentReply.statusId && safety < max_tweets) {
          safety++;
          if (fetchedTweets.has(currentReply.statusId)) break; // already have it
          try {
            const parentData = await fetchTweet(
              currentReply.screenName || authorScreenName,
              currentReply.statusId,
              refresh,
            );
            if (parentData.code !== 200 || !parentData.tweet) break;
            // Only follow self-replies (same author = thread)
            if (parentData.tweet.author.screen_name.toLowerCase() !== authorScreenName.toLowerCase()) break;
            const parent = { ...parentData.tweet, cache: parentData.cache };
            fetchedTweets.set(parent.id, parent);
            current = parent;
            currentReply = getReplyingTo(current);
          } catch {
            break;
          }
        }
      }

      // Step 3: Try to discover thread children
      // Find the root tweet (earliest by ID)
      const allTweetsSorted = Array.from(fetchedTweets.values()).sort((a, b) => {
        const diff = BigInt(a.id) - BigInt(b.id);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });
      const rootTweet = allTweetsSorted[0];

      // Try v2 conversation endpoint first (reliably unrolls author's thread downwards including self-replies)
      try {
        const conv = await api.fetchConversation(rootTweet.id, refresh);
        if (conv.code === 200) {
          const { authorPosts } = partitionConversation(conv);
          for (const item of authorPosts) {
            if (!fetchedTweets.has(item.id)) {
              fetchedTweets.set(item.id, { ...item, cache: conv.cache });
            }
          }
        }
      } catch {
        // Fall back to syndication below if conversation lookup fails
      }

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
          ? `\n\n💡 **Tip:** This post has ${tweet.replies} replies. To view top community replies as well, use read_conversation.`
          : "";
        const singleContent: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{
          type: "text" as const,
          text: `# Single Tweet\n\n${formatTweet(tweet)}${hint}${formatCacheInfo(tweet.cache)}`,
        }];
        if (include_media) {
          const imgs = await fetchImagesForTweets([tweet], 4);
          singleContent.push(...imgs);
        }
        return {
          content: singleContent,
          structuredContent: buildStructuredMeta(tweet.cache, {
            returned_count: 1,
            total_count: 1,
            truncated: false,
            has_media: tweetHasMedia(tweet),
          }),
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
        parts.push(formatTweet(threadTweets[i], i) + formatCacheInfo(threadTweets[i].cache, threadTweets[i].created_timestamp));
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      // Summary stats
      const totalLikes = threadTweets.reduce((sum, t) => sum + t.likes, 0);
      const totalRetweets = threadTweets.reduce((sum, t) => sum + (t.retweets ?? (t as any).reposts ?? 0), 0);
      parts.push(`**Thread stats:** ${threadTweets.length} tweets · ${formatNumber(totalLikes)} total likes · ${formatNumber(totalRetweets)} total retweets`);

      if (syndicationUsed) {
        parts.push("");
        parts.push("*Thread children discovered via syndication timeline.*");
      }

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [
        { type: "text" as const, text: parts.join("\n") },
      ];
      if (include_media && threadTweets.length > 0) {
        const images = await fetchImagesForTweets(threadTweets, 8);
        content.push(...images);
      }
      return {
        content,
        structuredContent: buildStructuredMeta(threadTweets[0]?.cache, {
          returned_count: threadTweets.length,
          total_count: threadTweets.length,
          truncated: false,
          has_media: threadTweets.some(tweetHasMedia),
        }),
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
    user: z.string().optional().describe("X/Twitter profile URL, @handle, or username"),
    username: z.string().optional().describe("Alias for user (username or @handle)"),
    handle: z.string().optional().describe("Alias for user (@handle or username)"),
    refresh: z.boolean().optional().default(false).describe("Fetch the current profile instead of the saved profile without expiry."),
  },
  READ_ONLY,
  async ({ user, username, handle, refresh }) => {
    const targetUser = firstNonEmpty(user, username, handle);
    if (!targetUser) {
      return {
        content: [{ type: "text" as const, text: "Please provide a user profile URL, handle, or username via 'user'." }],
        isError: true,
      };
    }
    const resolvedUsername = parseUserUrl(targetUser);
    if (!resolvedUsername) {
      return {
        content: [{ type: "text" as const, text: `Could not parse username from: ${targetUser}` }],
        isError: true,
      };
    }

    try {
      const data = await fetchUser(resolvedUsername, refresh);
      if (data.code !== 200 || !data.user) {
        return {
          content: [{ type: "text" as const, text: `FxTwitter API error: ${data.message} (code ${data.code})` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: formatUser(data.user) + formatCacheInfo(data.cache) }],
        structuredContent: buildStructuredMeta(data.cache, {
          returned_count: 1,
          total_count: 1,
          truncated: false,
          has_media: false,
        }),
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error fetching user: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── read_user_timeline ─────────────────────────────────────────────────────

server.tool(
  "read_user_timeline",
  "Fetch recent posts/statuses from an X/Twitter user timeline. Accepts @handle, plain username, or profile URL. Returns recent posts with timestamps, metrics, media URLs, and text.",
  {
    user: z.string().optional().describe("X/Twitter username, @handle, or profile URL (e.g. @TakashiSasaki or https://x.com/username)"),
    username: z.string().optional().describe("Alias for user (username or @handle)"),
    handle: z.string().optional().describe("Alias for user (@handle or username)"),
    count: z.number().optional().default(20).describe("Number of recent posts to fetch (max 20, default: 20)"),
    include_media: z.boolean().optional().default(false).describe("If true, fetch and return inline image blocks for photos and video thumbnails in recent posts (up to 6 images)."),
    refresh: z.boolean().optional().default(false).describe("Fetch upstream and replace saved data; otherwise reuse persistent cache."),
  },
  READ_ONLY,
  async ({ user, username, handle, count, include_media, refresh }) => {
    const targetUser = firstNonEmpty(user, username, handle);
    if (!targetUser) {
      return {
        content: [{ type: "text" as const, text: "Please provide a username, handle, or profile URL via 'user'." }],
        isError: true,
      };
    }
    const resolvedUsername = parseUserUrl(targetUser);
    if (!resolvedUsername) {
      return {
        content: [{ type: "text" as const, text: `Could not parse username from: ${targetUser}` }],
        isError: true,
      };
    }
    const safeCount = Math.min(Math.max(1, count), 20);
    try {
      const data = await api.fetchUserTimeline(resolvedUsername, safeCount, refresh);
      if (data.code !== 200 || !data.results) {
        return {
          content: [{ type: "text" as const, text: `Could not fetch timeline for @${resolvedUsername}: ${data.message || "Unknown error"} (code ${data.code})` }],
          isError: true,
        };
      }
      if (data.results.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No recent posts found for @${resolvedUsername}.` }],
        };
      }
      const parts: string[] = [];
      parts.push(`# Timeline for @${resolvedUsername} (${data.results.length} posts)`);
      parts.push("");
      for (let i = 0; i < data.results.length; i++) {
        parts.push(formatTweet(data.results[i], i));
        parts.push("");
        parts.push("---");
        parts.push("");
      }
      parts.push(formatCacheInfo(data.cache, data.results[0]?.created_timestamp));
      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [
        { type: "text" as const, text: parts.join("\n") },
      ];
      if (include_media && data.results.length > 0) {
        const images = await fetchImagesForTweets(data.results, 6);
        content.push(...images);
      }
      return {
        content,
        structuredContent: buildStructuredMeta(data.cache, {
          returned_count: data.results.length,
          total_count: data.results.length,
          truncated: false,
          has_media: data.results.some(tweetHasMedia),
        }),
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error fetching timeline for @${resolvedUsername}: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── read_conversation ──────────────────────────────────────────────────────

server.tool(
  "read_conversation",
  "Fetch an unrolled conversation thread and its top replies from an X/Twitter post. Accepts any tweet URL or ID. Automatically partitions the author's unrolled thread from community replies with visible parent-reply relationships. Set include_media=true to inspect all thread and reply images directly.",
  {
    url: z.string().optional().describe("X/Twitter URL or tweet ID (e.g. https://x.com/user/status/123 or just 123)"),
    url_or_id: z.string().optional().describe("Alias for url (URL or tweet ID)"),
    tweet_id: z.string().optional().describe("Alias for url (tweet ID or URL)"),
    id: z.string().optional().describe("Alias for url (tweet ID)"),
    include_replies: z.boolean().optional().default(true).describe("Include top community replies to the post (default: true)"),
    max_replies: z.number().optional().default(20).describe("Maximum number of community replies to include (default: 20, max: 100)"),
    include_media: z.boolean().optional().default(false).describe("If true, fetch and return inline image blocks for photos and video thumbnails in the conversation (up to 8 images)."),
    refresh: z.boolean().optional().default(false).describe("Fetch upstream and replace saved data; otherwise reuse persistent cache."),
  },
  READ_ONLY,
  async ({ url, url_or_id, tweet_id, id, include_replies, max_replies, include_media, refresh }) => {
    const targetUrl = firstNonEmpty(url, url_or_id, tweet_id, id);
    if (!targetUrl) {
      return {
        content: [{ type: "text" as const, text: "Please provide an X/Twitter post URL or tweet ID via 'url'." }],
        isError: true,
      };
    }
    const parsed = parseTweetUrl(targetUrl);
    if (!parsed) {
      return {
        content: [{ type: "text" as const, text: `Could not parse tweet URL or ID: ${targetUrl}` }],
        isError: true,
      };
    }
    try {
      const data = await api.fetchConversation(parsed.tweetId, refresh);
      if (data.code !== 200 || !data.status) {
        return {
          content: [{ type: "text" as const, text: `Could not fetch conversation for tweet ${parsed.tweetId}: ${data.message || "Unknown error"} (code ${data.code})` }],
          isError: true,
        };
      }
      const parts: string[] = [];
      // 1. Separate author's unrolled thread from third-party community replies
      const { authorPosts, communityReplies, authorScreenName } = partitionConversation(data);

      // Build label map for tree referencing
      const tweetLabelMap = new Map<string, string>();
      tweetLabelMap.set(data.status.id, "original post");
      for (let i = 0; i < authorPosts.length; i++) {
        if (authorPosts[i].id !== data.status.id) {
          tweetLabelMap.set(authorPosts[i].id, `thread post #${i + 1}`);
        }
      }

      parts.push(`# Conversation Thread by @${data.author?.screen_name || data.status.author.screen_name} (${authorPosts.length} post(s))`);
      parts.push(`*Original URL: ${data.status.url}*`);
      parts.push("");
      parts.push("---");
      parts.push("");

      for (let i = 0; i < authorPosts.length; i++) {
        parts.push(formatTweet(authorPosts[i], authorPosts.length > 1 ? i : undefined));
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      let displayedRepliesCount = 0;
      // 2. Render community replies with parent references and media links
      if (include_replies && communityReplies.length > 0) {
        const safeMaxReplies = Math.min(Math.max(1, max_replies), 100);
        const displayedReplies = communityReplies.slice(0, safeMaxReplies);
        displayedRepliesCount = displayedReplies.length;

        parts.push(`## Top Replies (${communityReplies.length})`);
        parts.push("");

        for (let i = 0; i < displayedReplies.length; i++) {
          const r = displayedReplies[i];
          tweetLabelMap.set(r.id, `Reply #${i + 1}`);

          const isAuthorReply = r.author?.screen_name?.toLowerCase() === authorScreenName;
          const authorBadge = isAuthorReply ? " **[Author]**" : "";

          // Resolve parent link
          const replyInfo = getReplyingTo(r);
          let parentRef = "";
          if (replyInfo.statusId) {
            const parentLabel = tweetLabelMap.get(replyInfo.statusId);
            if (parentLabel) {
              parentRef = `In reply to ${parentLabel} · `;
            } else if (replyInfo.screenName) {
              parentRef = `In reply to @${replyInfo.screenName} · `;
            }
          } else if (replyInfo.screenName) {
            parentRef = `In reply to @${replyInfo.screenName} · `;
          }

          const stats = [
            `${formatNumber(r.likes)} likes`,
            `${formatNumber(r.retweets ?? (r as any).reposts ?? 0)} retweets`,
          ].join(" · ");

          parts.push(`### Reply #${i + 1} by @${r.author.screen_name} (${r.author.name})${authorBadge}`);
          parts.push(r.text);
          parts.push("");

          // Render media links for replies if present
          const mediaLinks: string[] = [];
          if (r.media?.photos?.length) {
            r.media.photos.forEach((p, idx) => mediaLinks.push(`[Photo ${idx + 1}](${p.url})`));
          }
          if (r.media?.videos?.length) {
            r.media.videos.forEach((v, idx) => mediaLinks.push(`[Video ${idx + 1}](${v.url || v.thumbnail_url})`));
          }
          if (mediaLinks.length > 0) {
            parts.push(`**Media:** ${mediaLinks.join(", ")}`);
            parts.push("");
          }

          parts.push(`*${parentRef}${stats} · ${r.created_at}*`);
          parts.push(`*URL: ${r.url}*`);
          parts.push("");
        }

        if (communityReplies.length > displayedReplies.length) {
          const remaining = communityReplies.length - displayedReplies.length;
          parts.push(`*... and ${remaining} more replies (use max_replies=${communityReplies.length} to retrieve all).*`);
          parts.push("");
        }
      }

      parts.push(formatCacheInfo(data.cache));
      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [
        { type: "text" as const, text: parts.join("\n") },
      ];
      if (include_media) {
        const allTweets: FxTweet[] = [...authorPosts];
        if (include_replies && communityReplies.length > 0) {
          allTweets.push(...communityReplies);
        }
        const images = await fetchImagesForTweets(allTweets, 8);
        content.push(...images);
      }
      return {
        content,
        structuredContent: buildStructuredMeta(data.cache, {
          returned_count: displayedRepliesCount,
          total_count: communityReplies.length,
          truncated: include_replies && communityReplies.length > displayedRepliesCount,
          has_media: authorPosts.some(tweetHasMedia) || (include_replies && communityReplies.some(tweetHasMedia)),
          author_post_count: authorPosts.length,
          reply_returned_count: displayedRepliesCount,
          reply_total_count: communityReplies.length,
        }),
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error fetching conversation: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── read_trends ────────────────────────────────────────────────────────────

server.tool(
  "read_trends",
  "Fetch currently trending topics and hashtags on X/Twitter. Returns ranked trending topics with context descriptions.",
  {
    refresh: z.boolean().optional().default(false).describe("Fetch upstream and replace saved data; otherwise reuse persistent cache."),
  },
  READ_ONLY,
  async ({ refresh }) => {
    try {
      const data = await api.fetchTrends(refresh);
      if (data.code !== 200 || !data.trends) {
        return {
          content: [{ type: "text" as const, text: `Could not fetch trends: ${data.message || "Unknown error"} (code ${data.code})` }],
          isError: true,
        };
      }
      if (data.trends.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No trending topics currently returned." }],
        };
      }
      const lines: string[] = [];
      lines.push(`# Trending Topics on X`);
      lines.push(`*Total topics: ${data.trends.length}*`);
      lines.push("");
      for (let i = 0; i < data.trends.length; i++) {
        const t = data.trends[i];
        const rank = t.rank != null ? `#${t.rank}` : `#${i + 1}`;
        const ctx = t.context ? ` — *${t.context}*` : "";
        lines.push(`${rank} **${t.name}**${ctx}`);
      }
      lines.push(formatCacheInfo(data.cache));
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: buildStructuredMeta(data.cache, {
          returned_count: data.trends.length,
          total_count: data.trends.length,
          truncated: false,
          has_media: false,
        }),
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error fetching trends: ${err}` }],
        isError: true,
      };
    }
  }
);

// ── download_media ────────────────────────────────────────────────────────

server.tool(
  "download_media",
  `Download media (images/videos) from a tweet or direct media URL to the local filesystem or retrieve media URLs and inline images.

Returns media items with direct URLs, dimensions, types, and optionally downloaded local file paths and inline image blocks.
Useful for archiving tweet media or feeding images directly into multimodal LLMs or vision/OCR tools.

When output_dir is omitted, media files are not saved to disk; direct URLs and inline image blocks are returned.
When output_dir is provided, files are saved using the naming convention: {tweet_id}_{index}.{ext}
Example: 1234567890_0.jpg, 1234567890_1.mp4

Set include_thread=true to download or inspect media across all tweets in the thread in one operation.`,
  {
    url: z.string().optional().describe("X/Twitter URL, tweet ID, or direct image/video URL"),
    url_or_id: z.string().optional().describe("Alias for url"),
    tweet_id: z.string().optional().describe("Alias for url"),
    id: z.string().optional().describe("Alias for url"),
    media_url: z.string().optional().describe("Alias for url (direct media URL)"),
    output_dir: z
      .string()
      .optional()
      .describe(
        "Directory to save media files (optional; if omitted, files are not saved to disk)"
      ),
    media_type: z
      .enum(["images", "videos", "all"])
      .optional()
      .default("all")
      .describe("Which media types to download (default: all)"),
    refresh: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Refresh the saved tweet metadata before downloading. Media files are always downloaded."
      ),
    inline_images: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "If true (default), returns inline image blocks for photos so multimodal models can view them directly."
      ),
    include_thread: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "If true, collect and download/retrieve media across all posts in the conversation thread."
      ),
  },
  READ_ONLY,
  async ({ url, url_or_id, tweet_id, id, media_url, output_dir, media_type, refresh, inline_images, include_thread }) => {
    const targetUrl = firstNonEmpty(url, url_or_id, tweet_id, id, media_url);
    if (!targetUrl) {
      return {
        content: [{ type: "text" as const, text: "Please provide a tweet URL, tweet ID, or direct media URL via 'url'." }],
        isError: true,
      };
    }
    const parsed = parseTweetUrl(targetUrl);
    if (!parsed) {
      if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")) {
        try {
          if (output_dir) {
            await mkdir(output_dir, { recursive: true });
          }
          const res = await fetch(targetUrl);
          if (!res.ok) {
            return {
              content: [{ type: "text" as const, text: `Failed to download ${targetUrl}: HTTP ${res.status}` }],
              isError: true,
            };
          }
          const buffer = Buffer.from(await res.arrayBuffer());
          const mimeType = res.headers.get("content-type") || "";

          let ext = extname(new URL(targetUrl).pathname).split("?")[0];
          if (!ext) {
            const ct = mimeType.toLowerCase();
            if (ct.includes("jpeg") || ct.includes("jpg")) ext = ".jpg";
            else if (ct.includes("png")) ext = ".png";
            else if (ct.includes("gif")) ext = ".gif";
            else if (ct.includes("webp")) ext = ".webp";
            else if (ct.includes("mp4")) ext = ".mp4";
            else ext = ".jpg";
          }

          let filepath: string | undefined;
          if (output_dir) {
            const rawBase = basename(new URL(targetUrl).pathname).split("?")[0] || `media_${Date.now()}`;
            const baseWithoutExt = rawBase.endsWith(ext) ? rawBase.slice(0, -ext.length) : rawBase;
            filepath = join(output_dir, `${baseWithoutExt}${ext}`);
            await writeFile(filepath, buffer);
          }

          const isImage = mimeType.startsWith("image/") || [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext.toLowerCase());
          let imgBlock: InlineImageContent | undefined;
          if (inline_images && isImage && buffer) {
            let finalMime = mimeType.split(";")[0].trim().toLowerCase();
            if (!finalMime.startsWith("image/")) {
              if (ext === ".png") finalMime = "image/png";
              else if (ext === ".webp") finalMime = "image/webp";
              else if (ext === ".gif") finalMime = "image/gif";
              else finalMime = "image/jpeg";
            }
            imgBlock = {
              type: "image",
              data: buffer.toString("base64"),
              mimeType: finalMime,
            };
          }

          const sizeStr = buffer.length >= 1_000_000
            ? `${(buffer.length / 1_000_000).toFixed(1)}MB`
            : `${(buffer.length / 1_000).toFixed(0)}KB`;

          const lines: string[] = [
            `## Direct Media Download`,
            `- Direct URL: ${targetUrl}`,
            `- Size: ${sizeStr}`,
            `- Content-Type: ${mimeType || "unknown"}`,
          ];
          if (filepath) {
            lines.push(`- Local Path: \`${filepath}\``);
          }

          const content: Array<
            | { type: "text"; text: string }
            | { type: "image"; data: string; mimeType: string }
          > = [{ type: "text" as const, text: lines.join("\n") }];
          if (imgBlock) {
            content.push(imgBlock);
          }
          return { content };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error downloading direct media from ${targetUrl}: ${err}` }],
            isError: true,
          };
        }
      }

      return {
        content: [{ type: "text" as const, text: `Could not parse tweet URL or ID: ${targetUrl}` }],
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

      let tweetsToProcess: FxTweet[] = [data.tweet];
      if (include_thread) {
        try {
          const conv = await api.fetchConversation(parsed.tweetId, refresh);
          if (conv.code === 200) {
            const { authorPosts } = partitionConversation(conv);
            if (authorPosts.length > 0) {
              tweetsToProcess = authorPosts;
            }
          }
        } catch {
          // fallback to single tweet
        }
      }

      const hasAnyMedia = tweetsToProcess.some((t) => t.media?.photos?.length || t.media?.videos?.length);
      if (!hasAnyMedia) {
        const targetLabel = include_thread && tweetsToProcess.length > 1
          ? `thread of tweet ${data.tweet.id} (${tweetsToProcess.length} posts)`
          : `tweet ${data.tweet.id}`;
        return {
          content: [{ type: "text" as const, text: `No media found in ${targetLabel}` }],
        };
      }

      if (output_dir) {
        // Ensure output directory exists
        await mkdir(output_dir, { recursive: true });
      }

      interface MediaItem {
        tweetId: string;
        authorScreenName: string;
        type: "photo" | "video";
        sourceUrl: string;
        width: number;
        height: number;
        thumbnailUrl?: string;
        itemIndex: number;
      }

      const items: MediaItem[] = [];

      for (const t of tweetsToProcess) {
        let itemIdx = 0;
        if (media_type !== "videos" && t.media?.photos?.length) {
          for (const photo of t.media.photos) {
            items.push({
              tweetId: t.id,
              authorScreenName: t.author?.screen_name || data.tweet.author.screen_name,
              type: "photo",
              sourceUrl: photo.url,
              width: photo.width,
              height: photo.height,
              itemIndex: itemIdx++,
            });
          }
        }
        if (media_type !== "images" && t.media?.videos?.length) {
          for (const video of t.media.videos) {
            items.push({
              tweetId: t.id,
              authorScreenName: t.author?.screen_name || data.tweet.author.screen_name,
              type: "video",
              sourceUrl: video.url,
              width: video.width,
              height: video.height,
              thumbnailUrl: video.thumbnail_url,
              itemIndex: itemIdx++,
            });
          }
        }
      }

      if (items.length === 0) {
        return {
          content: [{
            type: "text" as const,
            text: `No ${media_type === "all" ? "" : media_type + " "}media found in ${include_thread && tweetsToProcess.length > 1 ? "thread" : `tweet ${data.tweet.id}`}`,
          }],
        };
      }

      interface ProcessedItem {
        tweetId: string;
        authorScreenName: string;
        type: "photo" | "video";
        sourceUrl: string;
        width: number;
        height: number;
        thumbnailUrl?: string;
        path?: string;
        size?: number;
        imageContent?: InlineImageContent;
      }

      const processed: ProcessedItem[] = [];
      const errors: string[] = [];

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        try {
          let buffer: Buffer | null = null;
          let mimeType = "";

          // Fetch if output_dir is given or if inline_images is true for photos
          if (output_dir || (inline_images && item.type === "photo")) {
            const res = await fetch(item.sourceUrl);
            if (!res.ok) {
              errors.push(`Failed to download ${item.sourceUrl}: HTTP ${res.status}`);
              processed.push({
                type: item.type,
                sourceUrl: item.sourceUrl,
                width: item.width,
                height: item.height,
                thumbnailUrl: item.thumbnailUrl,
              tweetId: item.tweetId,
              authorScreenName: item.authorScreenName,
              });
              continue;
            }

            buffer = Buffer.from(await res.arrayBuffer());
            mimeType = res.headers.get("content-type") || "";
          }

          let filepath: string | undefined;
          if (output_dir && buffer) {
            // Determine extension from URL or content-type
            let ext = extname(new URL(item.sourceUrl).pathname).split("?")[0];
            if (!ext) {
              const ct = mimeType.toLowerCase();
              if (ct.includes("jpeg") || ct.includes("jpg")) ext = ".jpg";
              else if (ct.includes("png")) ext = ".png";
              else if (ct.includes("gif")) ext = ".gif";
              else if (ct.includes("webp")) ext = ".webp";
              else if (ct.includes("mp4")) ext = ".mp4";
              else ext = item.type === "photo" ? ".jpg" : ".mp4";
            }

            const filename = `${item.tweetId}_${item.itemIndex}${ext}`;
            filepath = join(output_dir, filename);
            await writeFile(filepath, buffer);
          }

          let imgBlock: InlineImageContent | undefined;
          if (inline_images && item.type === "photo" && buffer) {
            let finalMime = mimeType.split(";")[0].trim().toLowerCase();
            if (!finalMime.startsWith("image/")) {
              const ext = extname(new URL(item.sourceUrl).pathname).split("?")[0].toLowerCase();
              if (ext === ".jpg" || ext === ".jpeg") finalMime = "image/jpeg";
              else if (ext === ".png") finalMime = "image/png";
              else if (ext === ".webp") finalMime = "image/webp";
              else if (ext === ".gif") finalMime = "image/gif";
              else finalMime = "image/jpeg";
            }
            imgBlock = {
              type: "image",
              data: buffer.toString("base64"),
              mimeType: finalMime,
            };
          }

          processed.push({
            tweetId: item.tweetId,
            authorScreenName: item.authorScreenName,
            type: item.type,
            sourceUrl: item.sourceUrl,
            width: item.width,
            height: item.height,
            thumbnailUrl: item.thumbnailUrl,
            path: filepath,
            size: buffer ? buffer.length : undefined,
            imageContent: imgBlock,
          });
        } catch (err) {
          errors.push(`Error downloading ${item.sourceUrl}: ${err}`);
          processed.push({
            type: item.type,
            sourceUrl: item.sourceUrl,
            width: item.width,
            height: item.height,
            thumbnailUrl: item.thumbnailUrl,
          tweetId: item.tweetId,
          authorScreenName: item.authorScreenName,
          });
        }
      }

      // Format output
      const lines: string[] = [];
      if (include_thread && tweetsToProcess.length > 1) {
        lines.push(`## Media from Thread (${tweetsToProcess.length} tweets)`);
        lines.push(`**Author:** @${data.tweet.author.screen_name}`);
      } else {
        lines.push(`## Media from Tweet ${data.tweet.id}`);
        lines.push(`**Author:** @${data.tweet.author.screen_name}`);
      }
      lines.push("");

      if (output_dir) {
        const savedCount = processed.filter(p => p.path).length;
        lines.push(`**${savedCount} file(s) saved to** \`${output_dir}\`\n`);
      }

      for (let idx = 0; idx < processed.length; idx++) {
        const p = processed[idx];
        const sizeStr = p.size != null
          ? (p.size >= 1_000_000 ? ` · ${(p.size / 1_000_000).toFixed(1)}MB` : ` · ${(p.size / 1_000).toFixed(0)}KB`)
          : "";
        const tweetContext = include_thread && tweetsToProcess.length > 1 ? ` · *Tweet ${p.tweetId}*` : "";
        lines.push(`- **${p.type.toUpperCase()} #${idx + 1}** (${p.width}×${p.height}${sizeStr})${tweetContext}`);
        lines.push(`  - Direct URL: ${p.sourceUrl}`);
        if (p.path) {
          lines.push(`  - Local Path: \`${p.path}\``);
        }
        if (p.thumbnailUrl) {
          lines.push(`  - Thumbnail: ${p.thumbnailUrl}`);
        }
      }

      if (errors.length > 0) {
        lines.push("");
        lines.push(`**Errors (${errors.length}):**`);
        for (const e of errors) {
          lines.push(`- ${e}`);
        }
      }

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [
        { type: "text" as const, text: lines.join("\n") },
      ];

      if (inline_images) {
        for (const p of processed) {
          if (p.imageContent) {
            content.push(p.imageContent);
          }
        }
      }

      return { content };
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

Accepts:
- An X/Twitter tweet URL or tweet ID (e.g. https://x.com/user/status/123 or 123)
- A direct image URL (https://...)
- A local file path (from download_media)

When given a tweet URL or ID with multiple photos, use photo_index (0-based) or /photo/N in the URL to select which photo to analyze.
Returns extracted text and OCR confidence. Best for text-heavy images like screenshots, code snippets, and diagrams with horizontal labels.

Note: For complex charts, heatmaps, or rotated axis labels (e.g. 90-degree rotated text), OCR may misread characters. By default (include_image=true), this tool also returns the image inline as an image block so multimodal LLMs can inspect the visual directly.`,
  {
    image: z
      .string()
      .optional()
      .describe(
        "X/Twitter tweet URL or ID, direct image URL (https://...), or local file path"
      ),
    image_path: z
      .string()
      .optional()
      .describe("Alias for image: local file path"),
    image_url: z
      .string()
      .optional()
      .describe("Alias for image: direct image URL"),
    url: z
      .string()
      .optional()
      .describe("Alias for image: tweet URL or image URL"),
    photo_index: z
      .number()
      .optional()
      .describe(
        "If a tweet contains multiple photos, zero-based index of the photo to analyze (default: 0, or parsed from /photo/N in URL)"
      ),
    lang: z
      .string()
      .optional()
      .default("eng")
      .describe(
        "Tesseract language code (default: eng). Examples: eng, jpn, eng+jpn, fra, deu, spa, chi_sim"
      ),
    include_image: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "If true (default), returns the image as an inline image block alongside OCR text so multimodal models can inspect complex visuals directly."
      ),
  },
  READ_ONLY,
  async ({ image, image_path, image_url, url, photo_index, lang, include_image }) => {
    const targetImage = firstNonEmpty(image, image_path, image_url, url);
    if (!targetImage) {
      return {
        content: [{ type: "text" as const, text: "Please provide an image target via 'image', 'image_path', 'image_url', or 'url'." }],
        isError: true,
      };
    }
    try {
      let imageInput: string | Buffer;
      let sourceInfo = "";

      const parsedTweet = parseTweetUrl(targetImage);
      const isDigits = /^\d+$/.test(targetImage.trim());
      let isTweet = false;

      if (isDigits) {
        // If it's pure digits, verify if a local file exists with that name
        try {
          await access(targetImage);
          isTweet = false;
        } catch {
          isTweet = true;
        }
      } else if (parsedTweet && /(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixvx\.com)/i.test(targetImage)) {
        isTweet = true;
      }

      if (isTweet && parsedTweet) {
        const data = await fetchTweet(parsedTweet.username, parsedTweet.tweetId);
        if (data.code !== 200 || !data.tweet) {
          return {
            content: [{
              type: "text" as const,
              text: `Could not fetch tweet for media analysis: ${data.message} (code ${data.code})`,
            }],
            isError: true,
          };
        }

        const photos = data.tweet.media?.photos;
        if (!photos || photos.length === 0) {
          return {
            content: [{
              type: "text" as const,
              text: `Tweet ${data.tweet.id} does not contain any photos to analyze.`,
            }],
            isError: true,
          };
        }

        const targetIdx = photo_index ?? parsedTweet.photoIndex ?? 0;
        if (targetIdx < 0 || targetIdx >= photos.length) {
          return {
            content: [{
              type: "text" as const,
              text: `Photo index ${targetIdx} is out of range. Tweet ${data.tweet.id} has ${photos.length} photo(s).`,
            }],
            isError: true,
          };
        }

        const selectedPhoto = photos[targetIdx];
        const res = await fetch(selectedPhoto.url);
        if (!res.ok) {
          return {
            content: [{
              type: "text" as const,
              text: `Failed to fetch tweet photo from ${selectedPhoto.url}: HTTP ${res.status}`,
            }],
            isError: true,
          };
        }
        imageInput = Buffer.from(await res.arrayBuffer());
        sourceInfo = `Tweet ${data.tweet.id} (photo ${targetIdx + 1}/${photos.length}: ${selectedPhoto.url})`;
      } else if (targetImage.startsWith("http://") || targetImage.startsWith("https://")) {
        // Fetch image from URL
        const res = await fetch(targetImage);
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
        sourceInfo = targetImage;
      } else {
        // Read local file
        try {
          imageInput = await readFile(targetImage);
          sourceInfo = targetImage;
        } catch (err) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Could not read file: ${targetImage}\n${err}`,
              },
            ],
            isError: true,
          };
        }
      }

      const tesseractOptions = getTesseractWorkerOptions();
      await mkdir(tesseractOptions.cachePath, { recursive: true, mode: 0o700 });
      const {
        data: { text, confidence },
      } = await Tesseract.recognize(imageInput, lang, tesseractOptions);

      const trimmedText = text.trim();

      const resolveInlineImage = (buf: Buffer | string): InlineImageContent | null => {
        if (!Buffer.isBuffer(buf)) return null;
        let mimeType = "image/png";
        if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) mimeType = "image/jpeg";
        else if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) mimeType = "image/png";
        else if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "RIFF") mimeType = "image/webp";
        else if (buf.length >= 3 && buf.toString("ascii", 0, 3) === "GIF") mimeType = "image/gif";
        return { type: "image", data: buf.toString("base64"), mimeType };
      };

      const lowConfidence = typeof confidence === "number" && confidence < 60;
      if (!trimmedText) {
        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [
          {
            type: "text" as const,
            text: `No text detected in image (${sourceInfo}). Confidence: ${confidence}%`,
          },
        ];
        if (include_image) {
          const img = resolveInlineImage(imageInput);
          if (img) content.push(img);
        }
        return {
          content,
          structuredContent: {
            source: sourceInfo,
            lang,
            confidence: confidence ?? null,
            low_confidence: true,
            characters: 0,
          },
        };
      }

      const lines: string[] = [];
      lines.push(`## OCR Result`);
      lines.push("");
      lines.push(`**Source:** \`${sourceInfo}\``);
      lines.push(`**Language:** ${lang}`);
      lines.push(`**Confidence:** ${confidence?.toFixed(1) ?? "N/A"}%`);
      lines.push(`**Characters:** ${trimmedText.length}`);
      if (lowConfidence) {
        lines.push("");
        lines.push(
          `> **Low OCR Confidence (${confidence.toFixed(1)}%):** Dense UI screenshots or small text may be misread. Try \`lang="eng+jpn"\` (or \`"jpn"\` for Japanese-only text) and inspect the attached inline image directly (\`include_image=true\`).`
        );
      }
      lines.push("");
      lines.push("### Extracted Text");
      lines.push("");
      lines.push("```");
      lines.push(trimmedText);
      lines.push("```");

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text" as const, text: lines.join("\n") }];
      if (include_image) {
        const img = resolveInlineImage(imageInput);
        if (img) content.push(img);
      }

      return {
        content,
        structuredContent: {
          source: sourceInfo,
          lang,
          confidence: confidence ?? null,
          low_confidence: lowConfidence,
          characters: trimmedText.length,
        },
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
        if (req.url?.split("?")[0] === "/api/cache-stats") {
          const headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store, max-age=0",
            "X-Content-Type-Options": "nosniff",
          };
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405, { ...headers, Allow: "GET, HEAD" });
            res.end(JSON.stringify({ error: "Method not allowed" }));
            return;
          }
          try {
            const stats = readCacheStatistics(cache.path);
            res.writeHead(200, headers);
            res.end(req.method === "HEAD" ? undefined : JSON.stringify(stats));
          } catch {
            res.writeHead(503, headers);
            res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "Cache statistics are temporarily unavailable" }));
          }
          return;
        }
        if (req.url === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", server: "x-scraper", version: VERSION, mcp_path: "/mcp" }));
          return;
        }
        if (req.method === "HEAD" && (req.url === "/mcp" || req.url?.startsWith("/mcp?"))) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end();
          return;
        }
        if (req.url === "/mcp" || req.url?.startsWith("/mcp?")) {
          if (req.method === "POST") {
            const { raw, parsed } = await readJsonBody(req);
            if (shouldHandleModernHttp(req, parsed)) {
              await handleModernHttpPost(req, res, raw, parsed, createServer, { serverInfo: SERVER_INFO });
              return;
            }
            const start = performance.now();
            const mcpServer = createServer();
            const httpTransport = new StreamableHTTPServerTransport({
              sessionIdGenerator: undefined,
            });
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
              const outcomes = scanResponsesDetailed(capture.getCapturedText(), wantedIds);
              for (const info of infos) {
                const analysis = outcomes.get(info.id);
                const outcome =
                  analysis?.outcome ??
                  (info.id === null || info.id === undefined
                    ? "accepted"
                    : res.statusCode >= 400
                      ? "http_error"
                      : "n/a");
                const isQuiet = process.env.MCP_LOG_QUIET === "1";
                const isToolCall = info.method === "tools/call";
                const isError = res.statusCode >= 400 || (typeof outcome === "string" && outcome.endsWith("_error"));
                if (!isQuiet || isToolCall || isError) {
                  const logData: Record<string, unknown> = {
                    ...info,
                    http: res.statusCode,
                    outcome,
                    ms: elapsedMs,
                    transport: "http",
                  };
                  if (analysis?.cache) logData.cache = analysis.cache;
                  if (analysis?.error_code !== undefined) logData.error_code = analysis.error_code;
                  if (analysis?.error_reason) logData.error_reason = analysis.error_reason;
                  if (res.statusCode >= 400) {
                    logData.error_code ??= "http_error";
                    logData.error_reason ??= "http_status";
                  }
                  console.error(`mcp_call ${JSON.stringify(logData)}`);
                }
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

          const protoHeader = req.headers[MCP_PROTOCOL_VERSION_HEADER];
          const protoValue = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
          if (protoValue !== undefined && !LEGACY_PROTOCOL_VERSIONS.has(protoValue)) {
            res.writeHead(405, { Allow: "POST" });
            res.end();
            return;
          }

          const start = performance.now();
          const mcpServer = createServer();
          const httpTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });

          if (req.method === "GET") {
            let logged = false;
            const logOutcome = () => {
              if (logged) return;
              logged = true;
              const elapsedMs = Math.round(performance.now() - start);
              const isQuiet = process.env.MCP_LOG_QUIET === "1";
              const isError = res.statusCode >= 400;
              if (!isQuiet || isError) {
                console.error(
                  `mcp_call ${JSON.stringify({ method: "sse_connect", id: null, http: res.statusCode, outcome: "closed", ms: elapsedMs, transport: "http" })}`
                );
              }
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
        console.error("HTTP error:", sanitizeErrorMessage(err));
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: String(err) }));
        }
      }
    });

    httpServer.listen(port, host, () => {
      console.error(`X-Scraper MCP server ${VERSION} listening on http://${host}:${port}/mcp; SQLite cache ${cache.enabled ? cache.path : "unavailable"}`);
    });
    return;
  }

  const server = createServer();
  const rawStdioTransport = new StdioServerTransport();
  const loggedStdioTransport = wrapTransportWithLogging(rawStdioTransport, { clientName: "stdio" });
  const stdioTransport = wrapTransportWithModernProtocol(loggedStdioTransport, { serverInfo: SERVER_INFO });
  await server.connect(stdioTransport);
  console.error(`X-Scraper MCP server ${VERSION} running on stdio; SQLite cache ${cache.enabled ? cache.path : "unavailable"}; no expiry`);
}

process.on("unhandledRejection", (reason) => {
  console.error("unhandled_rejection", sanitizeErrorMessage(reason));
});
process.on("uncaughtException", (err) => {
  console.error("uncaught_exception", sanitizeErrorMessage(err));
});

main().catch((err) => {
  console.error("Fatal error:", sanitizeErrorMessage(err));
  process.exit(1);
});
