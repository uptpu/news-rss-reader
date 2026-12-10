import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// An RSS/Atom feed the user chose to follow. Rows are created only when the
// user adds a feed (by URL or from the suggestion catalog) — never seeded.
export const feeds = sqliteTable("feeds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  url: text("url").notNull().unique(),
  siteUrl: text("site_url"),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One article fetched from a feed. `guid` is the feed's own item id (guid,
// link, or atom id) and is unique per feed, so a refresh inserts only items
// the artifact has not seen. `publishedAt` is the instant the feed claims;
// `fetchedAt` is when this artifact collected it.
export const articles = sqliteTable(
  "articles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    feedId: integer("feed_id").notNull(),
    guid: text("guid").notNull(),
    title: text("title").notNull(),
    link: text("link").notNull(),
    summary: text("summary").notNull().default(""),
    publishedAt: integer("published_at", { mode: "timestamp_ms" }),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    isRead: integer("is_read").notNull().default(0),
    starred: integer("starred").notNull().default(0),
  },
  (table) => [
    uniqueIndex("articles_feed_guid").on(table.feedId, table.guid),
    index("articles_published").on(table.publishedAt),
  ],
);

// Legacy: progress of the former in-artifact AI digest generation
// (removed 2026-12-10 — generation moved to an external script +
// Gemini API so the repeated job consumes no Muse tokens). The
// table is kept so no migration is needed; nothing writes to it now.
export const digestRuns = sqliteTable("digest_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  articleIds: text("article_ids").notNull(),
  partials: text("partials").notNull().default("[]"),
  nextChunk: integer("next_chunk").notNull().default(0),
  totalChunks: integer("total_chunks").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The latest theme digest (テーマ別集約): up to five themes invented
// from the unread articles' content (not the fixed suggestion
// categories). `themes` is the JSON of the validated digest:
// [{ emoji, name, groups: [{ heading, points: [{ text, articleIds }] }] }].
// Only the newest row is read; older rows are pruned on save. Rows are
// written only by `saveThemeDigest`, which stores a digest generated
// externally (script + Gemini API, every morning in the 05:00 hour).
// `generatedAt` is a timestamp_ms integer: milliseconds since epoch.
export const themeDigests = sqliteTable("theme_digests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  themes: text("themes").notNull(),
  articleCount: integer("article_count").notNull().default(0),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// An article the user explicitly marked 興味なし. The full article snapshot
// is kept here (not in `articles`) so the row can be restored by 元に戻す,
// while its presence acts as a blocklist: storeItems checks this table by
// guid and by title+published time so a dismissed article never comes back
// on the next refresh. `category` is the suggestion-catalog category of
// the source feed at dismissal time (null for non-catalog feeds), so the
// negative tendency signal survives even if the feed is later removed.
export const dismissedArticles = sqliteTable(
  "dismissed_articles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    feedId: integer("feed_id").notNull(),
    feedUrl: text("feed_url").notNull(),
    guid: text("guid").notNull(),
    title: text("title").notNull(),
    link: text("link").notNull().default(""),
    summary: text("summary").notNull().default(""),
    publishedAt: integer("published_at", { mode: "timestamp_ms" }),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    isRead: integer("is_read").notNull().default(0),
    starred: integer("starred").notNull().default(0),
    category: text("category"),
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("dismissed_feed_guid").on(table.feedId, table.guid),
    index("dismissed_feed").on(table.feedId),
    index("dismissed_category").on(table.category),
  ],
);
