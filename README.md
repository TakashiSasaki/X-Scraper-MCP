# X-Scraper-MCP

This fork adds a **persistent SQLite cache with no expiry** to the
[upstream X-Scraper-MCP](https://github.com/wcfcarolina13/X-Scraper-MCP).
Post and profile data is reused across tool calls and server restarts.
Set `refresh: true` to fetch again and replace a saved response.

An MCP (Model Context Protocol) server that reads X/Twitter posts, threads, and user profiles — directly inside Claude Code, Cursor, or any MCP-compatible client.

No Twitter API key required. No third-party services. No ads.

Built as a replacement for services like [Unrollnow](https://unrollnow.com/) — paste an X link, get clean readable content.

## Tools

| Tool | Description |
|------|-------------|
| `read_tweet` | Fetch a single tweet. Returns text, media, polls, quotes, engagement stats, community notes. |
| `read_thread` | Unroll a full thread into readable markdown. Walks up to the root and discovers children via syndication. Supports multi-URL input. |
| `read_user` | Fetch a user profile — bio, follower counts, join date, verification status. |
| `download_media` | Download images/videos from a tweet to local filesystem. Returns file paths, dimensions, and sizes. |
| `analyze_media` | Extract text from images using OCR (Tesseract.js). Accepts local files or URLs. |

### URL Formats

All tools accept any X/Twitter URL format:
- `https://x.com/user/status/123`
- `https://twitter.com/user/status/123`
- `https://fxtwitter.com/user/status/123`
- `https://vxtwitter.com/user/status/123`
- `@username` or bare `username` (for `read_user`)
- Bare tweet ID: `123456789`

## Setup

### Prerequisites

- Node.js 22.13+ (uses the built-in `node:sqlite` module)
- npm

### Install

```bash
git clone https://github.com/TakashiSasaki/X-Scraper-MCP.git
cd X-Scraper-MCP
npm ci
npm run build
```

### Configure in Claude Code

Add to your project's `.mcp.json` (or `~/.claude/settings.json` for global access):

```json
{
  "mcpServers": {
    "fxtwitter": {
      "command": "npx",
      "args": ["tsx", "/path/to/X-Scraper-MCP/src/index.ts"]
    }
  }
}
```

Replace `/path/to/X-Scraper-MCP` with the actual path where you cloned the repo.

### Configure in Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "fxtwitter": {
      "command": "npx",
      "args": ["tsx", "/path/to/X-Scraper-MCP/src/index.ts"]
    }
  }
}
```

## Usage

Once configured, the tools are available in any Claude conversation:

**Read a single tweet:**
> "Read this tweet: https://x.com/jack/status/20"

**Unroll a thread:**
> "Unroll this thread: https://x.com/user/status/123456"

**Read a profile:**
> "Who is @elonmusk on X?"

**Download media from a tweet:**
> "Download the images from this tweet to /tmp/media: https://x.com/user/status/123"

**OCR an image:**
> "Analyze the text in /tmp/media/123_0.jpg"

### Thread Unrolling

`read_thread` uses three strategies to assemble a complete thread:

1. **Walk up** — From the given tweet, follows `replying_to_status` links to find the thread root.
2. **Syndication discovery** — Scrapes Twitter's embed timeline to find child tweets by the same author.
3. **Multi-URL input** — Accepts multiple URLs (comma or newline separated) and stitches them together.

**Best practice:** If you have the *last* tweet in a thread, provide that URL — walking up is 100% reliable. If you only have the first tweet, syndication discovery handles it for recent threads.

```
# Single URL
read_thread("https://x.com/user/status/111")

# Multiple URLs for guaranteed coverage
read_thread("https://x.com/user/status/111, https://x.com/user/status/222, https://x.com/user/status/333")
```

## SQLite Cache

Successful FxTwitter post and profile responses are stored as JSON in SQLite.
There is **no TTL, automatic expiry, or automatic eviction**. The fetched time is
included in readable tool results so saved engagement counts and profile details
are not confused with a new retrieval.

- Posts are keyed by post ID, so a bare ID and different URL/handle formats share one entry.
- Profiles are keyed by a lowercase handle.
- `read_tweet`, `read_thread`, and `download_media` share saved post data.
- `read_user` reuses saved profile data.
- Thread results are rebuilt on each call; child discovery via syndication is
  always requested live, so saving posts does not freeze the list of replies.
- Image/video files and OCR results are not stored in the response cache.
- Concurrent requests for one missing item share one upstream request within
  the server process. SQLite WAL and a busy timeout support other connections.
- HTTP errors, API errors, malformed JSON, and responses whose identity does not
  match the requested item are not cached.

### Refresh saved data

The optional `refresh` parameter defaults to `false` and is available on
`read_tweet`, `read_thread`, `read_user`, and `download_media`:

```json
{"url": "https://x.com/jack/status/20", "refresh": true}
```

For `read_thread`, use `urls` instead of `url`; `refresh: true` applies to every
post fetched for that thread, including ancestors and discovered children.
For `read_user`, use `user`. For `download_media`, refresh applies to tweet
metadata; the media files are still downloaded each time.

A failed refresh reports the upstream failure; it does not silently return saved
data as a fresh result. The previous successful entry remains available to later
calls with `refresh: false`.

### Storage

The default file is `$XDG_CACHE_HOME/x-scraper-mcp/responses.sqlite3`, or
`~/.cache/x-scraper-mcp/responses.sqlite3` when `XDG_CACHE_HOME` is unset.
Set `X_SCRAPER_CACHE_DB` to an absolute file path to use another database:

```json
{
  "mcpServers": {
    "fxtwitter": {
      "command": "node",
      "args": ["/path/to/X-Scraper-MCP/dist/index.js"],
      "env": {"X_SCRAPER_CACHE_DB": "/path/to/private-cache/responses.sqlite3"}
    }
  }
}
```

SQLite is embedded; no database service or native npm add-on is needed. Node 22
may print an experimental SQLite notice to stderr, which leaves MCP stdout clean.
Cache I/O failures emit a warning to stderr and allow upstream retrieval to
continue. Runtime databases and SQLite sidecar files are ignored by Git.
To reset all saved data manually, stop the server before removing the database
and any `-wal` / `-shm` sidecars. The next start creates an empty cache.

### Validation and version

```bash
npm ci
npm run check
node dist/index.js --version
```

`npm run check` builds both the TypeScript entrypoint and the bundled plugin,
then runs offline unit and MCP protocol tests. Tests verify persistence without
expiry, refresh, error handling, request coalescing, shared thread entries, and
server restarts. The bundle is regenerated from source, rather than using the
upstream bundle unchanged.

The numeric version is the upstream base version. This fork is based on
[upstream commit `6a6f7ae`](https://github.com/wcfcarolina13/X-Scraper-MCP/commit/6a6f7ae3ac75d1647bd0f61b12acae3da13a6b04),
whose MCP/package version is `1.0.0` and whose plugin manifests use `1.0.1`.
Source metadata therefore uses `1.0.0+local.sqlite-cache` for the npm package
and `1.0.1+local.sqlite-cache` for the plugin manifests.

At runtime, source checkouts report `1.0.0+local.<commit>[.dirty]` in `--version`,
MCP `serverInfo.version`, and startup diagnostics. The suffix identifies the
actual fork commit, with `.dirty` for uncommitted changes. A source archive
without Git metadata reports `1.0.0+local.archive`. When adopting a new upstream
version, update the numeric base to match that upstream version.

## Live cache statistics

In Streamable HTTP mode, `GET /api/cache-stats` returns a fresh read-only SQLite
snapshot for each request. It includes record counts and JSON bytes by kind,
embedded timeline/conversation/trend counts, retrieval-time range, and file sizes
for the database, WAL, and SHM. Responses use `Cache-Control: no-store` and contain
aggregates only, without post text, account handles, cache keys, or local paths.
An unavailable cache returns HTTP 503 rather than fabricated empty statistics.

`web/index.html` is the service landing page. Serve it at `/` and proxy
`/api/cache-stats` to the same HTTP server on the same origin. The page requests
statistics immediately, every 10 seconds while visible, and when returning to the
tab. It has a manual refresh button and marks previous data as stale after a
failed update. HTML should also be served with `Cache-Control: no-store`.
The statistics request reads saved data; it does not refresh upstream posts or
change the cache's no-expiry policy.

## How It Works

Uses the free [FxTwitter API](https://github.com/FixTweet/FxTwitter) — the same backend that powers fxtwitter.com embed links. No authentication needed, no rate limits enforced (just don't abuse it).

For thread child discovery, falls back to Twitter's [syndication timeline](https://syndication.twitter.com) which serves embedded tweet widgets and exposes recent tweet IDs for public accounts.

### Output Format

All output is clean markdown:

```markdown
### Tweet by @user (Display Name)

The tweet text here...

**Photos:** 2 image(s)
  - https://pbs.twimg.com/media/xxx.jpg (1024x768)
  - https://pbs.twimg.com/media/yyy.jpg (1024x768)

*1.2K likes · 340 retweets · 56 replies · 45.2K views*
*Wed Feb 19 04:17:27 +0000 2026*
*Source: Twitter for iPhone*
*URL: https://x.com/user/status/123*
```

## Optional: ScrapeBadger MCP

For richer Twitter data (search, trending, advanced thread traversal), you can add [ScrapeBadger MCP](https://github.com/scrape-badger/scrapebadger-mcp) alongside this server:

```json
{
  "mcpServers": {
    "fxtwitter": {
      "command": "npx",
      "args": ["tsx", "/path/to/X-Scraper-MCP/src/index.ts"]
    },
    "scrapebadger": {
      "command": "uvx",
      "args": ["scrapebadger-mcp"],
      "env": {
        "SCRAPEBADGER_API_KEY": "your_key_here"
      }
    }
  }
}
```

Get a free API key (1,000 credits) at [scrapebadger.com](https://scrapebadger.com).

## Limitations

- **Protected accounts** — Cannot access tweets from private/protected accounts (same as any logged-out view).
- **Thread discovery** — Syndication timeline only contains recent tweets. For old threads, provide the last tweet URL or multiple URLs.
- **No search** — FxTwitter API doesn't support tweet search. Use ScrapeBadger for that.
- **Rate limits** — FxTwitter asks for respectful usage. No hard limits, but hammering the API may get you blocked.

## License

MIT

## Service icon

The original artwork is `web/favicon.svg`; PNG and maskable exports are in
`web/icons/`, with a real multi-size `web/favicon.ico` for legacy browsers.
`web/server-icons.json` contains the public MCP implementation icon metadata,
with PNG first and SVG as a scalable alternative. Keep its version queries in
sync with changes to the artwork. The icon images are public static assets;
MCP and application access policies are configured separately.

`deploy/icons.caddy` provides the `x_scraper_mcp_icons` snippet. Import its
file and then invoke the snippet with the absolute `web/` directory inside the
existing site block. Preserve the existing MCP and application access rules.
