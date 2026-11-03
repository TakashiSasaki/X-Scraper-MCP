// ── Types ──────────────────────────────────────────────────────────────────

export interface FxTweetAuthor {
  id: string;
  name: string;
  screen_name: string;
  avatar_url: string;
  description: string;
  location: string;
  url: string;
  followers: number;
  following: number;
  joined: string;
  likes: number;
  tweets: number;
  statuses?: number;
  protected: boolean;
  website?: { url: string; display_url: string };
}

export interface FxTweetMedia {
  photos?: Array<{ url: string; width: number; height: number }>;
  videos?: Array<{
    url: string;
    thumbnail_url: string;
    width: number;
    height: number;
    type: string;
  }>;
}

export interface FxTweetPollChoice {
  label: string;
  count: number;
  percentage: number;
}

export interface FxTweetRawText {
  text: string;
  facets?: Array<{
    type: string;
    indices: [number, number];
    original: string;
    replacement: string;
    display: string;
  }>;
}

export interface FxArticleBlock {
  key: string;
  text: string;
  type: string; // "unstyled" | "header-one" | "header-two" | "header-three" | "atomic" | "ordered-list-item" | "unordered-list-item" | "blockquote"
  inlineStyleRanges: Array<{ offset: number; length: number; style: string }>;
  entityRanges: Array<{ key: number; offset: number; length: number }>;
  data: Record<string, unknown>;
}

export interface FxArticleEntityMedia {
  localMediaId: string;
  mediaCategory: string;
  mediaId: string;
}

export interface FxArticleEntity {
  key: string;
  value: {
    type: string; // "MEDIA" | "LINK"
    mutability: string;
    data: {
      url?: string;
      mediaItems?: FxArticleEntityMedia[];
      entityKey?: string;
    };
  };
}

export interface FxArticle {
  id: string;
  title: string;
  preview_text: string;
  created_at: string;
  modified_at: string;
  cover_media?: {
    media_info?: {
      original_img_url?: string;
      original_img_width?: number;
      original_img_height?: number;
    };
  };
  content?: {
    blocks: FxArticleBlock[];
    entityMap: FxArticleEntity[];
  };
  media_entities?: Array<{
    media_id: string;
    media_info?: {
      original_img_url?: string;
      original_img_width?: number;
      original_img_height?: number;
    };
  }>;
}

export interface FxTweet {
  id: string;
  url: string;
  text: string;
  raw_text?: FxTweetRawText;
  author: FxTweetAuthor;
  replies: number;
  retweets: number;
  reposts?: number;
  likes: number;
  bookmarks?: number;
  views: number | null;
  created_at: string;
  created_timestamp: number;
  lang: string;
  replying_to: string | { screen_name?: string; status?: string; url?: string; profile_url?: string } | null;
  replying_to_status: string | null;
  source: string;
  media?: FxTweetMedia;
  quote?: FxTweet;
  poll?: { choices: FxTweetPollChoice[]; total_votes: number; ends_at: string };
  is_note_tweet?: boolean;
  community_note?: { text: string } | null;
  article?: FxArticle | null;
}

export interface FxTweetResponse {
  code: number;
  message: string;
  tweet: FxTweet | null;
}

export interface FxUserResponse {
  code: number;
  message: string;
  user: FxTweetAuthor | null;
}

export interface FxUserTimelineResponse {
  code: number;
  message?: string;
  results: FxTweet[];
  cursor?: {
    bottom?: string;
    top?: string;
  };
}

export interface FxConversationResponse {
  code: number;
  message?: string;
  status: FxTweet | null;
  thread?: FxTweet[];
  replies?: FxTweet[];
  author?: FxTweetAuthor;
  cursor?: {
    bottom?: string;
    top?: string;
  };
}

export interface FxTrendItem {
  name: string;
  rank?: number | null;
  context?: string;
}

export interface FxTrendsResponse {
  code: number;
  message?: string;
  timeline_type?: string;
  trends: FxTrendItem[];
  cursor?: {
    bottom?: string;
    top?: string;
  };
}
