// Actions for 毎朝のニュース収集 — a personal RSS news list.
//
// The user builds their own list of feeds (by URL, or from a small catalog of
// verified public feeds offered as suggestions). A scheduled `refreshFeeds`
// run every morning — plus a manual refresh button — fetches each enabled
// feed on the server and stores new articles; the page reads stored rows.
// Fetching one feed is bounded (15s timeout, response-size cap) and a failed
// feed keeps its stored articles: the failure is recorded per feed in the
// refresh status instead of emptying the list.

import {
defineAction,
refreshEach,
refreshStatus,
refreshStatusSchema,
z,
type ActionsModule,
type Ctx,
} from "./sdk";
import { and, desc, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { XMLParser } from "fast-xml-parser";
import * as schema from "./schema";

const FEEDS_REFRESH = "feeds";
const feedKey = (feed: { id: number }) => `feed-${feed.id}`;

// One feed fetch must finish well inside the user's patience bound; a feed
// that hangs is reported as failed and retried on the next refresh.
const FETCH_TIMEOUT_MS = 15_000;
const MAX_FEED_BYTES = 5_000_000;
const MAX_ITEMS_PER_FEED = 100;
const KEEP_DAYS = 30;

type FeedRow = typeof schema.feeds.$inferSelect;

interface ParsedItem {
  guid: string;
  title: string;
  link: string;
  summary: string;
  publishedAt: Date | null;
}

interface ParsedFeed {
  title: string;
  siteUrl: string | null;
  items: ParsedItem[];
}

// Suggestion-catalog categories, keyed by feed URL. This mirrors
// SUGGESTION_CATEGORIES in client/src/App.tsx (same URLs, same category
// names, same order) so a followed feed can be attributed to the catalog
// category it came from. Feeds whose URL is not in the catalog are not
// forced into a category — they simply don't contribute to tendencies.
const CATALOG_CATEGORIES: { category: string; urls: string[] }[] = [
  {
    category: "総合ニュース",
    urls: [
      "https://www3.nhk.or.jp/rss/news/cat0.xml",
      "https://www3.nhk.or.jp/rss/news/cat1.xml",
      "https://news.yahoo.co.jp/rss/topics/top-picks.xml",
      "https://www.jiji.com/rss/ranking.rdf",
      "https://mainichi.jp/rss/etc/mainichi-flash.rss",
      "https://www3.nhk.or.jp/rss/news/cat4.xml",
      "https://www3.nhk.or.jp/rss/news/cat6.xml",
      "https://b.hatena.ne.jp/hotentry.rss",
    ],
  },
  {
    category: "テクノロジー・IT",
    urls: [
      "https://rss.itmedia.co.jp/rss/2.0/news_bursts.xml",
      "https://rss.itmedia.co.jp/rss/2.0/ait.xml",
      "https://www.publickey1.jp/atom.xml",
      "https://pc.watch.impress.co.jp/data/rss/1.0/pcw/feed.rdf",
      "https://internet.watch.impress.co.jp/data/rss/1.0/iw/feed.rdf",
    ],
  },
  {
    category: "AI",
    urls: [
      "https://rss.itmedia.co.jp/rss/2.0/aiplus.xml",
      "https://ainow.ai/feed/",
    ],
  },
  {
    category: "プログラミング・学び",
    urls: [
      "https://qiita.com/popular-items/feed",
      "https://zenn.dev/feed",
      "https://dev.classmethod.jp/feed/",
      "https://b.hatena.ne.jp/hotentry/it.rss",
    ],
  },
  {
    category: "ガジェット・スマホ",
    urls: [
      "https://gigazine.net/news/rss_2.0/",
      "https://k-tai.watch.impress.co.jp/data/rss/1.0/ktw/feed.rdf",
      "https://www.gizmodo.jp/index.xml",
      "https://av.watch.impress.co.jp/data/rss/1.0/avw/feed.rdf",
    ],
  },
  {
    category: "経済・ビジネス",
    urls: [
      "https://www3.nhk.or.jp/rss/news/cat5.xml",
      "https://toyokeizai.net/list/feed/rss",
    ],
  },
  {
    category: "マネー・ファイナンス",
    urls: [
      "https://media.moneyforward.com/feeds/index",
      "https://limo.media/list/feed/rss",
      "https://financial-field.com/feed",
      "https://zuuonline.com/feed",
    ],
  },
  {
    category: "働き方・キャリア",
    urls: [
      "https://rss.itmedia.co.jp/rss/2.0/business.xml",
      "https://president.jp/list/rss",
    ],
  },
  {
    category: "科学",
    urls: ["https://www3.nhk.or.jp/rss/news/cat3.xml", "https://sorae.info/feed"],
  },
  {
    category: "生活・節約・ライフハック",
    urls: [
      "https://www.lifehacker.jp/index.xml",
    ],
  },
  {
    category: "エンタメ・スポーツ",
    urls: [
      "https://www3.nhk.or.jp/rss/news/cat2.xml",
      "https://www3.nhk.or.jp/rss/news/cat7.xml",
      "https://b.hatena.ne.jp/hotentry/entertainment.rss",
    ],
  },
];

const CATEGORY_BY_URL = new Map<string, string>(
  CATALOG_CATEGORIES.flatMap((c) => c.urls.map((url) => [url, c.category] as const)),
);

// A starred article signals stronger interest than a merely-read one.
// A dismissed (興味なし) article is a negative signal: it pulls the
// category score down, but never removes the category from the catalog.
const STAR_WEIGHT = 3;
const DISMISS_WEIGHT = 2;

const tendencyShape = z.object({
  category: z.string(),
  readCount: z.number(),
  starredCount: z.number(),
  dismissedCount: z.number(),
  score: z.number(),
});

const feedShape = z.object({
  id: z.number(),
  name: z.string(),
  url: z.string(),
  siteUrl: z.string().nullable(),
  enabled: z.boolean(),
  articleCount: z.number(),
  unreadCount: z.number(),
});

const bigTopicShape = z.object({
  articleId: z.number(),
  title: z.string(),
  link: z.string(),
  feedName: z.string(),
  mediaCount: z.number(),
  reportingCount: z.number(),
  mediaNames: z.array(z.string()),
  articleIds: z.array(z.number()),
  feedIds: z.array(z.number()),
  unreadCount: z.number(),
  latestAt: z.string().nullable(),
});

const articleShape = z.object({
  id: z.number(),
  feedId: z.number(),
  feedName: z.string(),
  title: z.string(),
  link: z.string(),
  summary: z.string(),
  publishedAt: z.string().nullable(),
  fetchedAt: z.string(),
  isRead: z.boolean(),
  starred: z.boolean(),
});

// テーマ別集約 (theme digest): up to five themes invented from the
// unread articles' content — these are NOT the fixed suggestion
// categories. Each theme carries an emoji and a name, is split into
// sub-headings, and each bullet point is a concrete summary (proper
// nouns and numbers kept) that cites the article ids it came from,
// so the page can link back to the source articles. Generation runs
// OUTSIDE this artifact (an external mechanical script + Gemini API,
// every morning in the 05:00 hour) so the repeated job consumes no
// Muse tokens; the result is written back through saveThemeDigest.
// There is deliberately no in-artifact AI generation action.
const digestPointShape = z.object({
  text: z.string(),
  articleIds: z.array(z.number()),
});
const digestGroupShape = z.object({
  heading: z.string(),
  points: z.array(digestPointShape),
});
const digestThemeShape = z.object({
  emoji: z.string(),
  name: z.string(),
  groups: z.array(digestGroupShape),
});
const digestThemesSchema = z.array(digestThemeShape);
const themeDigestShape = z.object({
  generatedAt: z.string(),
  articleCount: z.number(),
  themes: digestThemesSchema,
});
export const Actions = {
  listNews: defineAction({
    description:
      "Lists the user's RSS feeds with per-feed article and unread counts, the newest stored articles, per-category tendencies computed from read/starred states minus dismissed (興味なし) articles (score = read + starred×3 − dismissed×2), up to two big topics (大きな話題: stories covered in the last 48 hours by at least 3 distinct media — aggregator-carried articles counted by their publishing outlet, so one outlet arriving via two routes counts once — including at least 2 reporting media, so light entertainment/gossip/summary-only buzz never qualifies; as a user-requested exception, any topic group whose articles' titles mention 賞与 or ボーナス is never picked as a big topic, though those articles stay in the normal list), the latest theme digest (テーマ別集約, generated externally each morning and saved via saveThemeDigest; null until one is saved), and the per-feed refresh status.",
    request: z.object({
      limit: z.number().int().positive().max(300).default(150),
    }),
    response: z.object({
      feeds: z.array(feedShape),
      articles: z.array(articleShape),
      tendencies: z.array(tendencyShape),
      bigTopics: z.array(bigTopicShape),
      themeDigest: themeDigestShape.nullable(),
      status: refreshStatusSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const feedRows = await db.select().from(schema.feeds).orderBy(schema.feeds.id);
      const counts = await db
        .select({
          feedId: schema.articles.feedId,
          isRead: schema.articles.isRead,
          starred: schema.articles.starred,
        })
        .from(schema.articles);
      // Tendencies: read/starred counts per catalog category, minus the
      // dismissed (興味なし) count, computed from the stored rows on every
      // call so the page always matches the real data.
      // Score = read + starred × STAR_WEIGHT − dismissed × DISMISS_WEIGHT.
      // A negative score only lowers the category's order — the catalog
      // itself is never hidden or removed.
      const categoryByFeedId = new Map<number, string>();
      for (const f of feedRows) {
        const category = CATEGORY_BY_URL.get(f.url);
        if (category) categoryByFeedId.set(f.id, category);
      }
      const tally = new Map<string, { readCount: number; starredCount: number; dismissedCount: number }>();
      for (const c of CATALOG_CATEGORIES)
        tally.set(c.category, { readCount: 0, starredCount: 0, dismissedCount: 0 });
      for (const row of counts) {
        const category = categoryByFeedId.get(row.feedId);
        if (!category) continue;
        const entry = tally.get(category);
        if (!entry) continue;
        if (row.isRead === 1) entry.readCount++;
        if (row.starred === 1) entry.starredCount++;
      }
      const dismissedRows = await db
        .select({
          feedId: schema.dismissedArticles.feedId,
          feedUrl: schema.dismissedArticles.feedUrl,
          category: schema.dismissedArticles.category,
        })
        .from(schema.dismissedArticles);
      for (const row of dismissedRows) {
        const category =
          row.category ?? CATEGORY_BY_URL.get(row.feedUrl) ?? categoryByFeedId.get(row.feedId);
        if (!category) continue;
        const entry = tally.get(category);
        if (!entry) continue;
        entry.dismissedCount++;
      }
      const tendencies = CATALOG_CATEGORIES.map((c) => {
        const entry = tally.get(c.category) ?? { readCount: 0, starredCount: 0, dismissedCount: 0 };
        return {
          category: c.category,
          readCount: entry.readCount,
          starredCount: entry.starredCount,
          dismissedCount: entry.dismissedCount,
          score:
            entry.readCount + entry.starredCount * STAR_WEIGHT - entry.dismissedCount * DISMISS_WEIGHT,
        };
      });
      const articleRows = await db
        .select()
        .from(schema.articles)
        .orderBy(desc(schema.articles.publishedAt), desc(schema.articles.id))
        .limit(args.limit);
      // Big-topic detection runs over a wider, fresher pool than the
      // displayed list: every article whose effective time (published,
      // falling back to fetched) is inside the last 48 hours.
      const topicCutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const poolRows = await db
        .select()
        .from(schema.articles)
        .where(
          or(
            gte(schema.articles.publishedAt, topicCutoff),
            and(isNull(schema.articles.publishedAt), gte(schema.articles.fetchedAt, topicCutoff)),
          ),
        )
        .orderBy(desc(schema.articles.publishedAt), desc(schema.articles.id))
        .limit(900);
      const bigTopics = detectBigTopics(poolRows, feedRows);
      const [digestRow] = await db
        .select()
        .from(schema.themeDigests)
        .orderBy(desc(schema.themeDigests.id))
        .limit(1);
      let themeDigest: z.infer<typeof themeDigestShape> | null = null;
      if (digestRow) {
        try {
          themeDigest = {
            generatedAt: digestRow.generatedAt.toISOString(),
            articleCount: digestRow.articleCount,
            themes: digestThemesSchema.parse(JSON.parse(digestRow.themes)),
          };
        } catch {
          // A stored digest that no longer parses is treated as absent
          // rather than breaking the whole list.
          themeDigest = null;
        }
      }
      const nameById = new Map(feedRows.map((f) => [f.id, decodeEntities(f.name)]));
      return {
        feeds: feedRows.map((f) => ({
          id: f.id,
          name: decodeEntities(f.name),
          url: f.url,
          siteUrl: f.siteUrl,
          enabled: f.enabled === 1,
          articleCount: counts.filter((c) => c.feedId === f.id).length,
          unreadCount: counts.filter((c) => c.feedId === f.id && c.isRead === 0).length,
        })),
        articles: articleRows.map((a) => ({
          id: a.id,
          feedId: a.feedId,
          feedName: nameById.get(a.feedId) ?? "",
          title: decodeEntities(a.title),
          link: a.link,
          summary: cleanSummary(decodeEntities(a.summary)),
          publishedAt: a.publishedAt ? a.publishedAt.toISOString() : null,
          fetchedAt: a.fetchedAt.toISOString(),
          isRead: a.isRead === 1,
          starred: a.starred === 1,
        })),
        tendencies,
        bigTopics,
        themeDigest,
        status: await refreshStatus(ctx, FEEDS_REFRESH),
      };
    },
  }),

  addFeed: defineAction({
    description:
      "Adds an RSS/Atom feed by URL: fetches it once to learn its real title and latest articles, then stores the feed. Fails with a readable error when the URL is not a readable feed.",
    request: z.object({
      url: z.string().trim().url().max(2000),
    }),
    response: z.object({
      feed: feedShape,
      addedArticles: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.feeds).where(eq(schema.feeds.url, args.url));
      if (existing[0]) {
        throw new Error("このフィードはすでに追加されています。");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let parsed: ParsedFeed;
      try {
        parsed = await fetchFeed(args.url, controller.signal);
      } finally {
        clearTimeout(timer);
      }
      const [inserted] = await db
        .insert(schema.feeds)
        .values({ name: parsed.title, url: args.url, siteUrl: parsed.siteUrl, enabled: 1 })
        .returning();
      if (!inserted) throw new Error("フィードを保存できませんでした。");
      const added = await storeItems(ctx, inserted, parsed.items);
      ctx.invalidateQueries();
      return {
        feed: {
          id: inserted.id,
          name: inserted.name,
          url: inserted.url,
          siteUrl: inserted.siteUrl,
          enabled: true,
          articleCount: added,
          unreadCount: added,
        },
        addedArticles: added,
      };
    },
  }),

  removeFeed: defineAction({
    description: "Removes a feed and all of its stored articles from the user's list.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.batch([
        db.delete(schema.articles).where(eq(schema.articles.feedId, args.id)),
        db.delete(schema.feeds).where(eq(schema.feeds.id, args.id)),
      ]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setFeedEnabled: defineAction({
    description: "Turns a feed on or off; off feeds are skipped by the morning refresh but keep their articles.",
    request: z.object({ id: z.number().int().positive(), enabled: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.feeds)
        .set({ enabled: args.enabled ? 1 : 0 })
        .where(eq(schema.feeds.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  refreshFeeds: defineAction({
    description:
      "Fetches every enabled feed now and stores new articles; feeds that fail keep their stored articles and record the error. Runs on the morning schedule and from the refresh button.",
    request: z.object({}),
    response: z.object({ status: refreshStatusSchema }),
    async handler(ctx) {
      const feeds = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.feeds)
        .where(eq(schema.feeds.enabled, 1));
      try {
        const status = await refreshEach(ctx, FEEDS_REFRESH, {
          items: feeds,
          itemKey: feedKey,
          label: "feeds",
          fetch: (feed, signal) => fetchFeed(feed.url, signal),
          save: async (feed, parsed) => {
            await storeItems(ctx, feed, parsed.items);
            await pruneOld(ctx, feed);
          },
        });
        return { status };
      } finally {
        // Duplicates already stored (including the same article arriving
        // via two feeds, e.g. direct + Google News) are swept on every
        // refresh too, so the list stays clean on its own — even when
        // some feeds failed to fetch and refreshEach throws.
        await removeDuplicateArticles(ctx);
        ctx.invalidateQueries();
      }
    },
  }),

  saveThemeDigest: defineAction({
    description:
      "Saves an externally generated テーマ別集約 (theme digest) as the latest one shown on the page. Generation itself runs outside this artifact (external script + Gemini API every morning) so it consumes no app tokens; this action only validates and stores the result. Input: { themes: [{ emoji, name, groups: [{ heading, points: [{ text, articleIds }] }] }], articleCount } where articleIds cite stored article ids (1-3 per point are kept). Points citing no existing article, and empty groups/themes, are dropped; at most 5 themes are kept. The previous digest stays in place when nothing valid remains.",
    request: z.object({
      themes: z
        .array(
          z.object({
            emoji: z.string().max(16),
            name: z.string().trim().min(1).max(100),
            groups: z
              .array(
                z.object({
                  heading: z.string().trim().min(1).max(100),
                  points: z
                    .array(
                      z.object({
                        text: z.string().trim().min(1).max(1000),
                        articleIds: z.array(z.number().int().positive()).max(10),
                      }),
                    )
                    .max(30),
                }),
              )
              .max(10),
          }),
        )
        .min(1)
        .max(10),
      articleCount: z.number().int().min(0).max(100000),
    }),
    response: z.object({ ok: z.literal(true), themeDigest: themeDigestShape }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; themeDigest: z.infer<typeof themeDigestShape> }> {
      const db = ctx.db<typeof schema>();
      // Only citations to articles that actually exist survive, so a
      // point never links to a missing article.
      const citedIds = [
        ...new Set(
          args.themes.flatMap((t) => t.groups.flatMap((g) => g.points.flatMap((pt) => pt.articleIds))),
        ),
      ];
      const existing =
        citedIds.length > 0
          ? await db
              .select({ id: schema.articles.id })
              .from(schema.articles)
              .where(inArray(schema.articles.id, citedIds))
          : [];
      const themes = sanitizeDigestThemes(args.themes, new Set(existing.map((r) => r.id)));
      if (themes.length === 0) {
        throw new Error("有効なテーマがなかったため、まとめを保存しませんでした。");
      }
      const now = new Date();
      const [inserted] = await db
        .insert(schema.themeDigests)
        .values({ themes: JSON.stringify(themes), articleCount: args.articleCount, generatedAt: now })
        .returning();
      if (!inserted) throw new Error("まとめを保存できませんでした。");
      // Only the newest few digests are kept; the page reads the latest.
      const older = await db
        .select({ id: schema.themeDigests.id })
        .from(schema.themeDigests)
        .orderBy(desc(schema.themeDigests.id));
      for (const staleId of older.slice(5).map((r) => r.id)) {
        await db.delete(schema.themeDigests).where(eq(schema.themeDigests.id, staleId));
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        themeDigest: { generatedAt: now.toISOString(), articleCount: args.articleCount, themes },
      };
    },
  }),

  setArticleState: defineAction({
    description: "Marks one article read or unread, or stars/unstars it.",
    request: z.object({
      id: z.number().int().positive(),
      isRead: z.boolean().optional(),
      starred: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const patch: { isRead?: number; starred?: number } = {};
      if (args.isRead !== undefined) patch.isRead = args.isRead ? 1 : 0;
      if (args.starred !== undefined) patch.starred = args.starred ? 1 : 0;
      if (Object.keys(patch).length > 0) {
        await db.update(schema.articles).set(patch).where(eq(schema.articles.id, args.id));
        ctx.invalidateQueries();
      }
      return { ok: true };
    },
  }),

  dismissArticle: defineAction({
    description:
      "Marks one article as 興味なし: deletes it immediately, records a dismissal (blocklist + negative tendency signal) so refreshes never bring it back, and returns the dismissal id for undo.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.literal(true),
      dismissedId: z.number(),
      title: z.string(),
    }),
    async handler(ctx, args): Promise<{ ok: true; dismissedId: number; title: string }> {
      const db = ctx.db<typeof schema>();
      const [article] = await db
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, args.id));
      if (!article) throw new Error("その記事はすでにありません。");
      const [feed] = await db.select().from(schema.feeds).where(eq(schema.feeds.id, article.feedId));
      const category = feed ? (CATEGORY_BY_URL.get(feed.url) ?? null) : null;
      // If the same article was dismissed before (e.g. restored then
      // dismissed again), reuse that row instead of violating the unique
      // (feed, guid) index.
      const existing = await db
        .select()
        .from(schema.dismissedArticles)
        .where(
          and(
            eq(schema.dismissedArticles.feedId, article.feedId),
            eq(schema.dismissedArticles.guid, article.guid),
          ),
        );
      let dismissedId: number;
      if (existing[0]) {
        dismissedId = existing[0].id;
        await db
          .update(schema.dismissedArticles)
          .set({ dismissedAt: new Date(), title: article.title, category })
          .where(eq(schema.dismissedArticles.id, dismissedId));
      } else {
        const [inserted] = await db
          .insert(schema.dismissedArticles)
          .values({
            feedId: article.feedId,
            feedUrl: feed?.url ?? "",
            guid: article.guid,
            title: article.title,
            link: article.link,
            summary: article.summary,
            publishedAt: article.publishedAt,
            fetchedAt: article.fetchedAt,
            isRead: article.isRead,
            starred: article.starred,
            category,
          })
          .returning();
        if (!inserted) throw new Error("削除を保存できませんでした。");
        dismissedId = inserted.id;
      }
      await db.delete(schema.articles).where(eq(schema.articles.id, article.id));
      ctx.invalidateQueries();
      return { ok: true, dismissedId, title: decodeEntities(article.title) };
    },
  }),

  undoDismiss: defineAction({
    description:
      "Undoes a 興味なし dismissal: restores the article from its snapshot and removes the dismissal record, so its negative tendency signal and blocklist entry are withdrawn.",
    request: z.object({ dismissedId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [dismissed] = await db
        .select()
        .from(schema.dismissedArticles)
        .where(eq(schema.dismissedArticles.id, args.dismissedId));
      if (!dismissed) throw new Error("元に戻す記録が見つかりませんでした。");
      // The source feed may have been removed meanwhile; then there is
      // nowhere to restore to.
      const [feed] = await db.select().from(schema.feeds).where(eq(schema.feeds.id, dismissed.feedId));
      const feedByUrl = feed
        ? feed
        : (
            await db
              .select()
              .from(schema.feeds)
              .where(eq(schema.feeds.url, dismissed.feedUrl))
          )[0];
      if (!feedByUrl) throw new Error("元のフィードが削除されているため、元に戻せません。");
      const existing = await db
        .select({ id: schema.articles.id })
        .from(schema.articles)
        .where(
          and(eq(schema.articles.feedId, feedByUrl.id), eq(schema.articles.guid, dismissed.guid)),
        );
      if (!existing[0]) {
        await db.insert(schema.articles).values({
          feedId: feedByUrl.id,
          guid: dismissed.guid,
          title: dismissed.title,
          link: dismissed.link,
          summary: dismissed.summary,
          publishedAt: dismissed.publishedAt,
          fetchedAt: dismissed.fetchedAt,
          isRead: dismissed.isRead,
          starred: dismissed.starred,
        });
      }
      await db
        .delete(schema.dismissedArticles)
        .where(eq(schema.dismissedArticles.id, dismissed.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  dedupeArticles: defineAction({
    description:
      "Removes duplicate stored articles across feeds: rows whose canonical titles match (trailing publisher suffix such as the one Google News appends stripped, whitespace/symbol variance absorbed, at least 20 characters) with published times within 6 hours collapse to one row, preferring the direct publisher link over a news.google.com link and merging read/starred state onto the survivor; within one feed, rows with the same normalized title and published time also collapse. Safe to run repeatedly; a clean table reports zero.",
    request: z.object({}),
    response: z.object({ groups: z.number(), removed: z.number() }),
    async handler(ctx): Promise<{ groups: number; removed: number }> {
      const result = await removeDuplicateArticles(ctx);
      if (result.removed > 0) ctx.invalidateQueries();
      return result;
    },
  }),

  markAllRead: defineAction({
    description: "Marks every stored article as read.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.update(schema.articles).set({ isRead: 1 }).where(eq(schema.articles.isRead, 0));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;

// ---------------------------------------------------------------------------
// テーマ別集約 (theme digest) storage
//
// Generation is external (mechanical script + Gemini API, every
// morning in the 05:00 hour) so the repeated job consumes no Muse
// tokens; saveThemeDigest above is the only write path, and it only
// validates and stores. The former in-artifact AI generation
// (chunked inference runs) was removed on 2026-12-10 at the
// user's direction: 繰り返し処理にトークンかけたくない.

// Trust nothing about the ids the external generator returns: a point
// survives only with at least one citation to an article that exists
// in the stored set, and empty groups/themes are dropped. At most 5
// themes and 3 citations per point are kept, matching the display.
function sanitizeDigestThemes(
  raw: z.infer<typeof digestThemeShape>[],
  validIds: Set<number>,
): z.infer<typeof digestThemeShape>[] {
  return raw
    .slice(0, 5)
    .map((theme) => ({
      emoji: theme.emoji.trim().slice(0, 8) || "📰",
      name: theme.name.trim(),
      groups: theme.groups
        .map((group) => ({
          heading: group.heading.trim(),
          points: group.points
            .map((point) => ({
              text: point.text.trim(),
              articleIds: [...new Set(point.articleIds.filter((id) => validIds.has(id)))].slice(0, 3),
            }))
            .filter((point) => point.text.length > 0 && point.articleIds.length > 0),
        }))
        .filter((group) => group.heading.length > 0 && group.points.length > 0),
    }))
    .filter((theme) => theme.name.length > 0 && theme.groups.length > 0);
}

// ---------------------------------------------------------------------------
// Big topics (大きな話題)
//
// A "big topic" is one event/story carried by several DIFFERENT feeds at
// once — the cross-feed echo is the signal that major media are all over
// it. Detection is deliberately conservative and reporting-first, because
// the user complained that light feeds (entertainment, gossip, life-hack
// and roundup/まとめ items) are what floats to the top of the list:
//
// - Pool: articles from the last 48 hours only.
// - Grouping: two articles belong to one topic when their cleaned
//   titles match closely — identical after cleaning, at least two
//   shared specific title fragments (3+ characters; keywords / proper
//   nouns, containment allowed), one shared specific fragment plus
//   solid character trigram overlap, or high trigram overlap alone.
//   Generic fragments (提供開始, 登場, the search terms of the Google
//   News query feeds themselves, and everyday 2-character vocabulary
//   like 平均・万円・支給) never count. A cluster must still span at
//   least two different feeds to qualify.
// - Media counting: a topic's size is counted in distinct MEDIA
//   (配信元), not feeds. An article carried by an aggregator feed
//   (Google News, Hatena) belongs to the outlet that actually published
//   it — extracted from the title's publisher credit — so the same
//   Yahoo!ニュース story arriving via the Yahoo feed AND via Google
//   News counts as ONE medium, never two. Direct feeds count as their
//   own outlet (all NHK category feeds are one NHK, all Impress Watch
//   sites are one Impress).
// - Qualification: a group needs articles from at least 2 distinct
//   feeds, at least 3 distinct media, and at least 2 distinct reporting
//   media (a medium counts as reporting when a reporting-category feed
//   carries it and, for aggregator-carried articles, the publisher is
//   a news outlet — newspaper / wire / broadcaster). A buzz carried
//   only by light or aggregator feeds never qualifies.
// - Ranking: more reporting media first, then more distinct media,
//   then more distinct feeds, then the freshest article. At most
//   two topics are returned; fewer are shown when fewer qualify —
//   the list is never padded.
// - Representative: a direct reporting outlet's article wins (NHK /
//   Yahoo! top picks / wire / newspaper feeds first); aggregator feeds
//   (Google News, Hatena) are never chosen as representative while a
//   direct article exists in the group.

const REPORTING_CATEGORIES = new Set(["総合ニュース", "経済・ビジネス", "科学"]);

function isAggregatorFeed(feed: FeedRow): boolean {
  return feed.url.includes("news.google.com") || feed.url.includes("b.hatena.ne.jp");
}

function isReportingFeed(feed: FeedRow): boolean {
  const category = CATEGORY_BY_URL.get(feed.url);
  if (category) return REPORTING_CATEGORIES.has(category);
  const hay = `${feed.name} ${feed.url}`.toLowerCase();
  if (hay.includes("hatena")) return false;
  return /nhk|yahoo|jiji|mainichi|asahi|yomiuri|sankei|nikkei|kyodo|reuters|bloomberg|apnews|新聞|通信|ニュース/.test(
    hay,
  );
}

// Higher wins when picking a group's representative article and when
// ordering the media names on the card.
function representativeScore(feed: FeedRow): number {
  const reporting = isReportingFeed(feed);
  const aggregator = isAggregatorFeed(feed);
  let score = reporting ? (aggregator ? 600 : 1000) : aggregator ? 100 : 300;
  const url = feed.url;
  if (url.includes("nhk.or.jp/rss/news/cat0")) score += 90;
  else if (url.includes("news.yahoo.co.jp")) score += 85;
  else if (url.includes("jiji.com")) score += 80;
  else if (url.includes("mainichi.jp")) score += 78;
  else if (url.includes("nhk.or.jp")) score += 70;
  else if (/asahi|yomiuri|sankei|nikkei|kyodo/.test(url)) score += 65;
  else if (url.includes("toyokeizai")) score += 40;
  else if (url.includes("news.google.com")) score += 20;
  return score;
}

const TOPIC_STOP_FRAGMENTS = new Set([
  "ニュース",
  "Yahoo",
  "Google",
  "記事",
  "写真",
  "動画",
  "ページ",
  "提供開始",
  "開始",
  "発売",
  "発表",
  "登場",
  "公開",
  "実施",
  "開催",
  "対応",
  "利用",
  "可能",
  "以上",
  "以下",
  "新た",
  "日本",
  "最新",
  "速報",
  "まとめ",
  "Watch",
  "やじうまWatch",
  "AI",
  "生成AI",
  "経済",
  "節約",
  "ポイ活",
  "新NISA",
  "日発売",
  "月日",
  "万円",
  "平均",
  "月額",
  "調査",
  "結果",
  "公表",
]);

// Strips the syndication furniture from a title: the trailing
// " - Publisher" Google News appends, and a trailing parenthesised
// broadcaster/publisher credit.
function topicCleanTitle(title: string): string {
  let t = decodeEntities(title).trim();
  const sep = t.lastIndexOf(" - ");
  if (sep > 10) {
    const suffix = t.slice(sep + 3).trim();
    if (suffix.length > 0 && suffix.length <= 22 && !/[。！？]/.test(suffix)) {
      t = t.slice(0, sep).trim();
    }
  }
  return t.replace(/[（(][^）)]*(?:ニュース|新聞|放送|テレビ|ラジオ|Watch)[^）)]*[）)]\s*$/, "").trim();
}

// Digits are dropped (78万円 vs 92万円 is the same topic told by two
// prefectures) and so is all punctuation/spacing.
function topicNormalize(title: string): string {
  return topicCleanTitle(title)
    .replace(/[0-9０-９]+/g, "")
    .replace(/[\s　・、。，．「」『』【】（）()［］\[\]:：;；!！?？/／\-―—…|｜|]/g, "");
}

function topicFragments(title: string): Set<string> {
  const out = new Set<string>();
  const add = (raw: string) => {
    const f = raw.replace(/[0-9０-９]+/g, "").trim();
    if (f.length >= 2 && !TOPIC_STOP_FRAGMENTS.has(f)) out.add(f);
  };
  for (const part of topicCleanTitle(title).split(
    /[\s　・、。，．「」『』【】（）()［］\[\]:：;；!！?？/／\-―—…|｜|]+/,
  )) {
    if (!part) continue;
    add(part);
    for (const sub of part.split(/[はがをにのではともへや]/)) add(sub);
  }
  return out;
}

function topicTrigrams(title: string): Set<string> {
  const n = topicNormalize(title);
  const set = new Set<string>();
  for (let i = 0; i + 3 <= n.length; i++) set.add(n.slice(i, i + 3));
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const v of a) if (b.has(v)) shared++;
  return shared / (a.size + b.size - shared);
}


// Counts fragment pairs that are specific enough to tie two titles to
// one story: both sides at least 3 characters, equal or one containing
// the other (ボーナス inside ボーナス支給). Two-character fragments
// (平均, 万円, 支給…) are everyday vocabulary in money/news titles and
// chaining on them merged unrelated articles, so they never count.
function sharedSpecificCount(a: Set<string>, b: Set<string>): number {
  let count = 0;
  const used = new Set<string>();
  for (const x of a) {
    if (x.length < 3) continue;
    for (const y of b) {
      if (used.has(y) || y.length < 3) continue;
      if (x === y || x.includes(y) || y.includes(x)) {
        count++;
        used.add(y);
        break;
      }
    }
  }
  return count;
}

interface TopicPrep {
  id: number;
  feedId: number;
  title: string;
  rawTitle: string;
  link: string;
  isRead: boolean;
  effectiveAt: Date;
  normalized: string;
  fragments: Set<string>;
  trigrams: Set<string>;
}

function sameTopic(a: TopicPrep, b: TopicPrep): boolean {
  if (a.normalized && a.normalized === b.normalized) return true;
  const shared = sharedSpecificCount(a.fragments, b.fragments);
  if (shared >= 2) return true;
  const jac = jaccard(a.trigrams, b.trigrams);
  if (jac >= 0.4) return true;
  if (jac >= 0.25 && shared >= 1) return true;
  return false;
}

// --- Media (配信元) identity -------------------------------------------
//
// The publisher credit of an aggregator-carried article: a trailing
// parenthesised broadcaster/newspaper credit wins (it precedes the
// portal suffix in "…（KSB瀬戸内海放送） - Yahoo!ニュース"), otherwise
// the trailing " - Publisher" suffix.
function extractPublisher(title: string): string | null {
  const decoded = decodeEntities(title);
  const paren = decoded.match(/[（(]([^）)]*(?:放送|テレビ|新聞|通信)[^）)]*)[）)]\s*(?:\s*-.*)?$/);
  if (paren?.[1]) return paren[1].trim();
  const sep = decoded.lastIndexOf(" - ");
  if (sep > 10) {
    const suffix = decoded.slice(sep + 3).trim();
    if (suffix.length > 0 && suffix.length <= 22 && !/[。！？]/.test(suffix)) return suffix;
  }
  return null;
}

// Publisher names that are the same outlet as a direct feed share that
// feed's outlet key, so Yahoo!ニュース via Google News and the Yahoo
// feed itself are one medium.
const PUBLISHER_OUTLET_KEYS: Record<string, string> = {
  "Yahoo!ニュース": "yahoo.co.jp",
  "NHKニュース": "nhk.or.jp",
  "毎日新聞": "mainichi.jp",
  "時事通信": "jiji.com",
  "時事通信社": "jiji.com",
  "東洋経済オンライン": "toyokeizai.net",
  "ITmedia": "itmedia.co.jp",
  "株式会社インプレス": "impress.co.jp",
  "GIGAZINE": "gigazine.net",
};

const NEWS_PUBLISHER_KEYS = new Set([
  "yahoo.co.jp",
  "nhk.or.jp",
  "mainichi.jp",
  "jiji.com",
  "toyokeizai.net",
]);

const NEWS_PUBLISHER_NAMES = new Set([
  "47NEWS",
  "TBS NEWS DIG",
  "テレ朝NEWS",
  "日テレNEWS NNN",
  "FNNプライムオンライン",
  "ロイター",
  "ブルームバーグ",
]);

function isNewsPublisher(name: string): boolean {
  const key = PUBLISHER_OUTLET_KEYS[name];
  if (key) return NEWS_PUBLISHER_KEYS.has(key);
  if (NEWS_PUBLISHER_NAMES.has(name)) return true;
  return /新聞|通信|放送|テレビ|ラジオ/.test(name);
}

function publisherKey(name: string): string {
  return PUBLISHER_OUTLET_KEYS[name] ?? `pub:${name.replace(/\s+/g, "").toLowerCase()}`;
}

// Portal brands that mostly syndicate other outlets' articles. When
// several articles in one cluster carry the identical headline, they
// are the same article text travelling through portals — the group
// counts once, as its originating outlet (see detectBigTopics).
const PORTAL_PUBLISHER_KEYS = new Set([
  "pub:ライブドアニュース",
  "pub:infoseek",
  "pub:auwebポータル",
  "pub:ｄメニューニュース",
  "pub:dメニューニュース",
  "pub:msn",
  "pub:gooニュース",
  "pub:エキサイトニュース",
  "pub:ニフティニュース",
]);

// One outlet per publisher domain: NHK's category feeds are one NHK,
// the Impress Watch sites are one Impress, and so on.
function outletKey(feed: FeedRow): string {
  let host = "";
  try {
    host = new URL(feed.siteUrl ?? feed.url).hostname;
  } catch {
    return `feed:${feed.id}`;
  }
  const labels = host.split(".").filter(Boolean);
  const multi = /(?:^|\.)(?:co|or|ne|ac|go)\.jp$/.test(host);
  const take = multi ? 3 : 2;
  return labels.length > take ? labels.slice(-take).join(".") : host;
}

interface ArticleMedia {
  key: string;
  label: string;
  reporting: boolean;
}

// Which medium an article belongs to. Aggregator articles belong to
// their publisher; the medium counts as reporting only when a
// reporting-category feed carries it AND (for aggregator articles)
// the publisher is a news outlet — a newspaper name on a PR/survey
// article inside a Google News query feed is not reporting weight.
function articleMedia(article: TopicPrep, feed: FeedRow): ArticleMedia {
  if (isAggregatorFeed(feed)) {
    const publisher = extractPublisher(article.rawTitle);
    if (publisher) {
      return {
        key: publisherKey(publisher),
        label: publisher,
        reporting: isReportingFeed(feed) && isNewsPublisher(publisher),
      };
    }
    return { key: `feed:${feed.id}`, label: decodeEntities(feed.name), reporting: false };
  }
  return {
    key: outletKey(feed),
    label: decodeEntities(feed.name),
    reporting: isReportingFeed(feed),
  };
}

type ArticleRow = typeof schema.articles.$inferSelect;

function detectBigTopics(
  rows: ArticleRow[],
  feedRows: FeedRow[],
): z.infer<typeof bigTopicShape>[] {
  const feedById = new Map(feedRows.map((f) => [f.id, f]));
  const prep: TopicPrep[] = rows
    .filter((r) => feedById.has(r.feedId))
    .map((r) => ({
      id: r.id,
      feedId: r.feedId,
      title: decodeEntities(r.title),
      rawTitle: r.title,
      link: r.link,
      isRead: r.isRead === 1,
      effectiveAt: r.publishedAt ?? r.fetchedAt,
      normalized: topicNormalize(r.title),
      fragments: topicFragments(r.title),
      trigrams: topicTrigrams(r.title),
    }))
    .sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime());

  // Greedy clustering, newest first. An article joins an existing
  // cluster only when it strongly matches one member (identical
  // normalized title, 3+ shared specific fragments, or trigram
  // overlap ≥ 0.4) or matches at least two members at the normal
  // bar — and the matched member must be within 18 hours, because
  // coverage of one story lands within hours, not days. This is
  // deliberately not single-linkage union-find: on the full 48-hour
  // pool, one weak bridge article chained dozens of unrelated money /
  // lifestyle articles into a single mega-cluster. Pairs inside one
  // feed may join too — a Google News feed carries the same story
  // from several different publishers, each a distinct medium — but
  // a cluster still has to span at least two feeds to qualify.
  // Candidate clusters come from an inverted index over specific
  // (3+ character) fragments plus exact normalized titles.
  const PAIR_WINDOW_MS = 18 * 60 * 60 * 1000;
  const clusterList: TopicPrep[][] = [];
  const fragToClusters = new Map<string, Set<number>>();
  const normToCluster = new Map<string, number>();
  const indexArticle = (p: TopicPrep, clusterIdx: number) => {
    for (const f of p.fragments) {
      if (f.length < 3) continue;
      const set = fragToClusters.get(f);
      if (set) set.add(clusterIdx);
      else fragToClusters.set(f, new Set([clusterIdx]));
    }
    if (p.normalized && !normToCluster.has(p.normalized)) {
      normToCluster.set(p.normalized, clusterIdx);
    }
  };
  for (const p of prep) {
    const candidates = new Set<number>();
    for (const f of p.fragments) {
      if (f.length < 3) continue;
      fragToClusters.get(f)?.forEach((i) => candidates.add(i));
    }
    const byNorm = p.normalized ? normToCluster.get(p.normalized) : undefined;
    if (byNorm !== undefined) candidates.add(byNorm);
    let joined = -1;
    for (const ci of [...candidates].sort((a, b) => a - b)) {
      const members = clusterList[ci];
      if (!members) continue;
      let strong = false;
      let weak = 0;
      for (const m of members) {
        if (Math.abs(p.effectiveAt.getTime() - m.effectiveAt.getTime()) > PAIR_WINDOW_MS) continue;
        if (p.normalized && p.normalized === m.normalized) {
          strong = true;
          break;
        }
        const ss = sharedSpecificCount(p.fragments, m.fragments);
        const jac = jaccard(p.trigrams, m.trigrams);
        // Strong: identical titles (handled above), 3+ shared
        // specific fragments, heavy trigram overlap, or 2+ shared
        // specific fragments together with real overall title
        // overlap (≥ 0.15) — the shape of the same story headlined
        // from two angles (national vs prefectural bonus coverage
        // measures 0.17–0.28 on real data). Two generic fragments
        // alone never make a strong match: unrelated money and
        // lifestyle titles share vocabulary, but their overall
        // trigram overlap stays near zero.
        if (ss >= 3 || jac >= 0.4 || (ss >= 2 && jac >= 0.15)) {
          strong = true;
          break;
        }
        if (sameTopic(p, m)) weak++;
      }
      if (strong || weak >= 2) {
        joined = ci;
        break;
      }
    }
    if (joined >= 0) {
      clusterList[joined]?.push(p);
      indexArticle(p, joined);
    } else {
      clusterList.push([p]);
      indexArticle(p, clusterList.length - 1);
    }
  }
  // Merge phase: two clusters that are the same story told from two
  // sides (national vs prefectural coverage of the same bonus
  // payment day, whose titles share only a couple of fragments) are
  // joined — but only when at least two cross-cluster article pairs
  // match and at least one of those pairs is solid (identical
  // normalized titles, 3+ shared specific fragments, or trigram
  // overlap ≥ 0.15). A single weak bridge never merges clusters, so
  // the mega-cluster chaining stays out.
  for (let round = 0; round < 3; round++) {
    const refs: { p: TopicPrep; c: number }[] = [];
    clusterList.forEach((members, c) => {
      for (const p of members) refs.push({ p, c });
    });
    const fragIndex = new Map<string, number[]>();
    const normIndex = new Map<string, number[]>();
    refs.forEach((ref, i) => {
      for (const f of ref.p.fragments) {
        if (f.length < 3) continue;
        const list = fragIndex.get(f);
        if (list) list.push(i);
        else fragIndex.set(f, [i]);
      }
      if (ref.p.normalized) {
        const list = normIndex.get(ref.p.normalized);
        if (list) list.push(i);
        else normIndex.set(ref.p.normalized, [i]);
      }
    });
    const pairKeys = new Set<string>();
    const collect = (list: number[] | undefined) => {
      if (!list || list.length < 2 || list.length > 150) return;
      for (let x = 0; x < list.length; x++) {
        for (let y = x + 1; y < list.length; y++) {
          const a = list[x] ?? 0;
          const b = list[y] ?? 0;
          pairKeys.add(a < b ? `${a}:${b}` : `${b}:${a}`);
        }
      }
    };
    for (const list of fragIndex.values()) collect(list);
    for (const list of normIndex.values()) collect(list);
    const cross = new Map<string, { count: number; solid: boolean }>();
    for (const key of pairKeys) {
      const [ai, bi] = key.split(":").map(Number) as [number, number];
      const ra = refs[ai];
      const rb = refs[bi];
      if (!ra || !rb || ra.c === rb.c) continue;
      if (Math.abs(ra.p.effectiveAt.getTime() - rb.p.effectiveAt.getTime()) > PAIR_WINDOW_MS) continue;
      const ss = sharedSpecificCount(ra.p.fragments, rb.p.fragments);
      const jac = jaccard(ra.p.trigrams, rb.p.trigrams);
      const identical = Boolean(ra.p.normalized && ra.p.normalized === rb.p.normalized);
      const matches = identical || ss >= 2 || jac >= 0.4 || (ss >= 1 && jac >= 0.25);
      if (!matches) continue;
      const ck = ra.c < rb.c ? `${ra.c}:${rb.c}` : `${rb.c}:${ra.c}`;
      const entry = cross.get(ck) ?? { count: 0, solid: false };
      entry.count++;
      if (identical || ss >= 3 || jac >= 0.15) entry.solid = true;
      cross.set(ck, entry);
    }
    let mergedThisRound = false;
    for (const [ck, entry] of cross) {
      if (entry.count < 2 || !entry.solid) continue;
      const [ca, cb] = ck.split(":").map(Number) as [number, number];
      const target = clusterList[ca];
      const source = clusterList[cb];
      if (!target || !source || source.length === 0) continue;
      target.push(...source);
      clusterList[cb] = [];
      mergedThisRound = true;
      break;
    }
    if (!mergedThisRound) break;
  }

  const clusters = new Map<number, TopicPrep[]>(
    clusterList
      .filter((members) => members.length > 0)
      .map((members, i) => [i, members] as [number, TopicPrep[]]),
  );

  interface Scored {
    topic: z.infer<typeof bigTopicShape>;
    reportingCount: number;
    mediaCount: number;
    feedCount: number;
    latestMs: number;
  }
  const scored: Scored[] = [];
  for (const members of clusters.values()) {
    // User-requested exception (2026-12-10): the user has no interest
    // in 賞与・ボーナス stories, so a topic group with 賞与 or
    // ボーナス in any member title (representative included) is
    // never picked for the 大きな話題 pickup, even when it meets
    // every other bar. The articles themselves stay in the normal
    // newest-first list untouched — this only removes the pickup.
    if (members.some((m) => /賞与|ボーナス/.test(m.title))) continue;
    const feedIds = [...new Set(members.map((m) => m.feedId))];
    if (feedIds.length < 2) continue;
    // One story's coverage lands within about a day and a half; a
    // cluster spanning longer is a chain of different stories.
    const times = members.map((m) => m.effectiveAt.getTime());
    if (Math.max(...times) - Math.min(...times) > 36 * 60 * 60 * 1000) continue;
    // Distinct media (配信元) in this cluster, with labels for the card
    // and a per-medium best representative score for ordering.
    // Articles in the cluster that carry the IDENTICAL headline are
    // the same article text syndicated through several portals
    // (e.g. one KSB story reprinted by ライブドア, Infoseek and
    // au Webポータル): they count once, as the originating outlet —
    // a non-portal publisher named by any copy in the group wins;
    // if two different non-portal publishers share the headline
    // they are genuinely separate articles and count separately.
    interface MediaContribution {
      key: string;
      label: string;
      reporting: boolean;
      score: number;
    }
    const contributions: MediaContribution[] = [];
    const byHeadline = new Map<string, TopicPrep[]>();
    for (const m of members) {
      if (!m.normalized) {
        contributions.push(...singleMedia(m));
        continue;
      }
      const group = byHeadline.get(m.normalized);
      if (group) group.push(m);
      else byHeadline.set(m.normalized, [m]);
    }
    function singleMedia(m: TopicPrep): MediaContribution[] {
      const feed = feedById.get(m.feedId);
      if (!feed) return [];
      const media = articleMedia(m, feed);
      return [{ ...media, score: representativeScore(feed) }];
    }
    for (const group of byHeadline.values()) {
      if (group.length === 1) {
        contributions.push(...singleMedia(group[0]!));
        continue;
      }
      const medias = group.flatMap((m) => singleMedia(m));
      const originators = new Map<string, MediaContribution>();
      for (const c of medias) {
        if (!PORTAL_PUBLISHER_KEYS.has(c.key) && !c.key.startsWith("feed:")) {
          const existing = originators.get(c.key);
          if (existing) {
            existing.reporting = existing.reporting || c.reporting;
            existing.score = Math.max(existing.score, c.score);
          } else originators.set(c.key, { ...c });
        }
      }
      if (originators.size === 1) {
        const only = [...originators.values()][0]!;
        only.score = Math.max(only.score, ...medias.map((c) => c.score));
        contributions.push(only);
      } else if (originators.size > 1) {
        contributions.push(...medias);
      } else {
        const best = [...medias].sort((a, b) => b.score - a.score)[0];
        if (best) contributions.push(best);
      }
    }
    const mediaByKey = new Map<string, { label: string; reporting: boolean; score: number }>();
    for (const c of contributions) {
      const existing = mediaByKey.get(c.key);
      if (existing) {
        existing.reporting = existing.reporting || c.reporting;
        existing.score = Math.max(existing.score, c.score);
      } else {
        mediaByKey.set(c.key, { label: c.label, reporting: c.reporting, score: c.score });
      }
    }
    const mediaCount = mediaByKey.size;
    const reportingCount = [...mediaByKey.values()].filter((v) => v.reporting).length;
    // The audit-proof bar: at least 3 distinct media, at least 2 of
    // them reporting. The same story arriving twice from one outlet
    // (direct feed + aggregator) is one medium and never qualifies.
    if (mediaCount < 3 || reportingCount < 2) continue;

    const representative = [...members].sort((a, b) => {
      const fa = feedById.get(a.feedId);
      const fb = feedById.get(b.feedId);
      const scoreDiff =
        (fb ? representativeScore(fb) : 0) - (fa ? representativeScore(fa) : 0);
      return scoreDiff || b.effectiveAt.getTime() - a.effectiveAt.getTime();
    })[0];
    if (!representative) continue;
    const repFeed = feedById.get(representative.feedId);
    // The card labels the representative by its originating outlet.
    // Selection already prefers a direct article from the outlet
    // (representativeScore tiers); when the group's only copy of
    // that outlet's story arrived through an aggregator, the label
    // still names the outlet (Yahoo!ニュース), not the carrying
    // aggregator feed.
    let repFeedName = repFeed ? decodeEntities(repFeed.name) : "";
    if (repFeed && isAggregatorFeed(repFeed)) {
      const repMedia = articleMedia(representative, repFeed);
      if (!repMedia.key.startsWith("feed:")) repFeedName = repMedia.label;
    }
    const mediaNames = [...mediaByKey.values()]
      .sort((a, b) => b.score - a.score)
      .map((v) => v.label);
    const latestMs = Math.max(...members.map((m) => m.effectiveAt.getTime()));
    scored.push({
      topic: {
        articleId: representative.id,
        title: representative.title,
        link: representative.link,
        feedName: repFeedName,
        mediaCount,
        reportingCount,
        mediaNames,
        articleIds: members.map((m) => m.id),
        feedIds,
        unreadCount: members.filter((m) => !m.isRead).length,
        latestAt: new Date(latestMs).toISOString(),
      },
      reportingCount,
      mediaCount,
      feedCount: feedIds.length,
      latestMs,
    });
  }
  scored.sort(
    (a, b) =>
      b.reportingCount - a.reportingCount ||
      b.mediaCount - a.mediaCount ||
      b.feedCount - a.feedCount ||
      b.latestMs - a.latestMs,
  );
  // Up to two topics; when fewer groups qualify, only those are
  // returned — the slots are never padded with weaker groups.
  return scored.slice(0, 2).map((s) => s.topic);
}

// Two items are the same article when they share a guid, OR when they sit in
// the same feed with the same normalized title and the same published time.
// The title+time rule exists because Google News feeds attach a different
// link (and guid) to the same story on every fetch, so link-based dedupe
// alone let the same story land twice side by side.
function titleTimeKey(title: string, publishedAt: Date | null): string {
  return `${normalizeTitle(title)}|${publishedAt ? publishedAt.getTime() : "null"}`;
}

function normalizeTitle(value: string): string {
  return decodeEntities(value).replace(/\s+/g, " ").trim();
}

// Cross-feed duplicates (added 2026-12-10, user report: the same LIMO
// article arrived both from the LIMO feed itself and via a Google News
// query feed, side by side in the list). The same article travelling
// through two feeds is recognised by its canonical title: the trailing
// " - <publisher>" suffix Google News appends is stripped, then
// whitespace and symbol variance is absorbed (NFKC, case-folded, only
// letters and digits kept — digits stay, so 4436円 remains part of the
// identity). Two rows are the same article across feeds only when the
// canonical titles match exactly, are at least 20 characters (short
// titles are too collision-prone), and the published times are within
// 6 hours. A different outlet reporting the same story under a slightly
// different headline never matches, so genuine multi-media coverage is
// untouched. When copies collide, the direct publisher link wins over
// a news.google.com link.
const CROSS_FEED_MIN_TITLE_LENGTH = 20;
const CROSS_FEED_TIME_WINDOW_MS = 6 * 60 * 60 * 1000;

function dedupeCanonicalTitle(title: string): string {
  let t = decodeEntities(title).trim();
  const sep = t.lastIndexOf(" - ");
  if (sep >= CROSS_FEED_MIN_TITLE_LENGTH) {
    const suffix = t.slice(sep + 3).trim();
    // A publisher credit, not part of the headline: a few characters to
    // a few dozen, never containing sentence punctuation. Very short
    // tails (前編, 続報…) are headline, not a credit, and stay.
    if (suffix.length >= 3 && suffix.length <= 40 && !/[。！？]/.test(suffix)) {
      t = t.slice(0, sep).trim();
    }
  }
  t = t
    .replace(/[（(][^）)]*(?:ニュース|新聞|放送|テレビ|ラジオ|Watch)[^）)]*[）)]\s*$/, "")
    .trim();
  return t
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function isGoogleNewsLink(link: string): boolean {
  try {
    return new URL(link).hostname === "news.google.com";
  } catch {
    return link.includes("news.google.com");
  }
}

function withinCrossFeedWindow(a: Date | null, b: Date | null): boolean {
  if (!a || !b) return false;
  return Math.abs(a.getTime() - b.getTime()) <= CROSS_FEED_TIME_WINDOW_MS;
}

// Inserts only items that are not already stored — in this feed (guid /
// title+time) or in any feed (canonical title + close published time) —
// and returns how many were new. Duplicates inside the fetched batch
// itself are dropped too. When an incoming direct-publisher copy meets
// a stored Google News copy of the same article, the stored row is
// upgraded in place to the direct copy (same row id, read/starred state
// kept) instead of adding a second row; the reverse order simply drops
// the Google News copy. Read state of existing articles is untouched.
async function storeItems(ctx: Ctx, feed: FeedRow, items: ParsedItem[]): Promise<number> {
  const db = ctx.db<typeof schema>();
  if (items.length === 0) return 0;
  const existing = await db
    .select({
      id: schema.articles.id,
      feedId: schema.articles.feedId,
      guid: schema.articles.guid,
      title: schema.articles.title,
      link: schema.articles.link,
      publishedAt: schema.articles.publishedAt,
    })
    .from(schema.articles);
  const sameFeed = existing.filter((r) => r.feedId === feed.id);
  const seenGuids = new Set(sameFeed.map((r) => r.guid));
  const seenTitleKeys = new Set(sameFeed.map((r) => titleTimeKey(r.title, r.publishedAt)));
  // Cross-feed index over every stored article, by canonical title.
  interface ExistingRef {
    id: number;
    link: string;
    publishedAt: Date | null;
  }
  const crossIndex = new Map<string, ExistingRef[]>();
  for (const row of existing) {
    const canonical = dedupeCanonicalTitle(row.title);
    if (canonical.length < CROSS_FEED_MIN_TITLE_LENGTH) continue;
    const ref: ExistingRef = { id: row.id, link: row.link, publishedAt: row.publishedAt };
    const list = crossIndex.get(canonical);
    if (list) list.push(ref);
    else crossIndex.set(canonical, [ref]);
  }
  // Blocklist: articles the user dismissed (興味なし) never come back.
  // Matched by guid and by title+published time, and looked up by feed id
  // AND by feed URL so the block survives a feed being removed and
  // re-added (which assigns a new feed id). The same article dismissed
  // under one feed also blocks its copy arriving via another feed
  // (canonical title + close published time).
  const dismissed = await db
    .select({
      feedId: schema.dismissedArticles.feedId,
      feedUrl: schema.dismissedArticles.feedUrl,
      guid: schema.dismissedArticles.guid,
      title: schema.dismissedArticles.title,
      publishedAt: schema.dismissedArticles.publishedAt,
    })
    .from(schema.dismissedArticles);
  const dismissedCross = new Map<string, (Date | null)[]>();
  for (const d of dismissed) {
    if (d.feedId === feed.id || d.feedUrl === feed.url) {
      seenGuids.add(d.guid);
      seenTitleKeys.add(titleTimeKey(d.title, d.publishedAt));
    }
    const canonical = dedupeCanonicalTitle(d.title);
    if (canonical.length < CROSS_FEED_MIN_TITLE_LENGTH) continue;
    const list = dismissedCross.get(canonical);
    if (list) list.push(d.publishedAt);
    else dismissedCross.set(canonical, [d.publishedAt]);
  }
  const fresh: ParsedItem[] = [];
  const freshCanonical: { canonical: string; item: ParsedItem }[] = [];
  const replacements: { id: number; item: ParsedItem }[] = [];
  const replacedIds = new Set<number>();
  for (const item of items) {
    const key = titleTimeKey(item.title, item.publishedAt);
    if (seenGuids.has(item.guid) || seenTitleKeys.has(key)) continue;
    const canonical = dedupeCanonicalTitle(item.title);
    if (canonical.length >= CROSS_FEED_MIN_TITLE_LENGTH && item.publishedAt) {
      const dismissedTimes = dismissedCross.get(canonical) ?? [];
      if (dismissedTimes.some((t) => withinCrossFeedWindow(t, item.publishedAt))) continue;
      const storedMatches = (crossIndex.get(canonical) ?? []).filter((r) =>
        withinCrossFeedWindow(r.publishedAt, item.publishedAt),
      );
      const batchMatch = freshCanonical.find(
        (f) =>
          f.canonical === canonical &&
          withinCrossFeedWindow(f.item.publishedAt, item.publishedAt),
      );
      if (storedMatches.length > 0 || batchMatch) {
        const incomingDirect = !isGoogleNewsLink(item.link);
        if (
          incomingDirect &&
          !batchMatch &&
          storedMatches.every((r) => isGoogleNewsLink(r.link))
        ) {
          // Only Google News copies are stored: upgrade one in place to
          // this direct copy, keeping its id and read/starred state.
          // Any further stored copies are collapsed by the dedupe sweep
          // at the end of the refresh. The item's guid cannot collide
          // with another row of this feed — seenGuids already checked.
          const target = storedMatches.find((r) => !replacedIds.has(r.id));
          if (target) {
            replacements.push({ id: target.id, item });
            replacedIds.add(target.id);
            target.link = item.link;
            seenGuids.add(item.guid);
            seenTitleKeys.add(key);
            continue;
          }
        }
        if (
          incomingDirect &&
          storedMatches.length === 0 &&
          batchMatch &&
          isGoogleNewsLink(batchMatch.item.link)
        ) {
          // Same batch carried the Google News copy first: keep the
          // direct copy in its place.
          const idx = fresh.indexOf(batchMatch.item);
          if (idx >= 0) fresh[idx] = item;
          batchMatch.item = item;
          seenGuids.add(item.guid);
          seenTitleKeys.add(key);
          continue;
        }
        continue;
      }
    }
    seenGuids.add(item.guid);
    seenTitleKeys.add(key);
    fresh.push(item);
    if (canonical.length >= CROSS_FEED_MIN_TITLE_LENGTH) {
      freshCanonical.push({ canonical, item });
    }
  }
  for (const { id, item } of replacements) {
    await db
      .update(schema.articles)
      .set({
        feedId: feed.id,
        guid: item.guid,
        title: item.title,
        link: item.link,
        summary: item.summary,
        publishedAt: item.publishedAt,
      })
      .where(eq(schema.articles.id, id));
  }
  if (fresh.length === 0) return 0;
  const now = new Date();
  await db.insert(schema.articles).values(
    fresh.map((i) => ({
      feedId: feed.id,
      guid: i.guid,
      title: i.title,
      link: i.link,
      summary: i.summary,
      publishedAt: i.publishedAt,
      fetchedAt: now,
    })),
  );
  return fresh.length;
}

// Collapses duplicate rows already stored, in two phases:
// 1. Cross-feed: same canonical title (≥20 chars) with published times
//    within 6 hours of the cluster's earliest copy. The survivor is the
//    direct-publisher copy (a news.google.com link loses), then the row
//    carrying the most state (starred, then read, then lowest id).
// 2. Within one feed: same normalized title, same published time (the
//    original rule, which also covers short titles phase 1 skips).
// Any read/starred flags found only on a removed row are merged onto
// the survivor first, so no user state is lost.
async function removeDuplicateArticles(
  ctx: Ctx,
): Promise<{ groups: number; removed: number }> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.articles).orderBy(schema.articles.id);
  let groups = 0;
  let removed = 0;
  const statements: BatchItem<"sqlite">[] = [];
  const removedIds = new Set<number>();

  const collapse = (
    list: typeof rows,
    survivorFirst: (a: (typeof rows)[number], b: (typeof rows)[number]) => number,
  ) => {
    if (list.length < 2) return;
    groups++;
    const sorted = [...list].sort(survivorFirst);
    const [keep, ...rest] = sorted;
    if (!keep) return;
    const mergedStarred = list.some((r) => r.starred === 1) ? 1 : 0;
    const mergedRead = list.some((r) => r.isRead === 1) ? 1 : 0;
    if (keep.starred !== mergedStarred || keep.isRead !== mergedRead) {
      statements.push(
        db
          .update(schema.articles)
          .set({ starred: mergedStarred, isRead: mergedRead })
          .where(eq(schema.articles.id, keep.id)),
      );
      // Keep the in-memory row in step so phase 2 merges from the
      // already-merged state.
      keep.starred = mergedStarred;
      keep.isRead = mergedRead;
    }
    for (const extra of rest) {
      statements.push(db.delete(schema.articles).where(eq(schema.articles.id, extra.id)));
      removedIds.add(extra.id);
      removed++;
    }
  };

  // Phase 1: cross-feed canonical-title clusters.
  const byCanonical = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.publishedAt) continue;
    const canonical = dedupeCanonicalTitle(row.title);
    if (canonical.length < CROSS_FEED_MIN_TITLE_LENGTH) continue;
    const list = byCanonical.get(canonical);
    if (list) list.push(row);
    else byCanonical.set(canonical, [row]);
  }
  for (const list of byCanonical.values()) {
    if (list.length < 2) continue;
    const byTime = [...list].sort(
      (a, b) =>
        (a.publishedAt?.getTime() ?? 0) - (b.publishedAt?.getTime() ?? 0) || a.id - b.id,
    );
    // Anchor-window clustering: a copy joins the cluster only while it
    // is within the window of the cluster's earliest copy, so a chain
    // of reposts days apart never collapses into one group.
    let cluster: typeof rows = [];
    let anchorMs = 0;
    const flush = () => {
      collapse(
        cluster,
        (a, b) =>
          Number(isGoogleNewsLink(a.link)) - Number(isGoogleNewsLink(b.link)) ||
          b.starred - a.starred ||
          b.isRead - a.isRead ||
          a.id - b.id,
      );
      cluster = [];
    };
    for (const row of byTime) {
      const ms = row.publishedAt?.getTime() ?? 0;
      if (cluster.length === 0) {
        anchorMs = ms;
        cluster = [row];
      } else if (ms - anchorMs <= CROSS_FEED_TIME_WINDOW_MS) {
        cluster.push(row);
      } else {
        flush();
        anchorMs = ms;
        cluster = [row];
      }
    }
    flush();
  }

  // Phase 2: the original within-feed rule over the rows phase 1 kept.
  const byKey = new Map<string, typeof rows>();
  for (const row of rows) {
    if (removedIds.has(row.id)) continue;
    const key = `${row.feedId}|${titleTimeKey(row.title, row.publishedAt)}`;
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  for (const list of byKey.values()) {
    collapse(list, (a, b) => b.starred - a.starred || b.isRead - a.isRead || a.id - b.id);
  }

  const [first, ...restStatements] = statements;
  if (first) await db.batch([first, ...restStatements]);
  return { groups, removed };
}

// Keeps the list bounded: unstarred articles go away on refresh once they are
// both dated more than KEEP_DAYS ago and were collected more than KEEP_DAYS
// ago, so a feed whose items carry old dates is not emptied the moment it is
// fetched. Starred articles stay until the user removes the feed.
async function pruneOld(ctx: Ctx, feed: FeedRow): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000);
  await db
    .delete(schema.articles)
    .where(
      and(
        eq(schema.articles.feedId, feed.id),
        eq(schema.articles.starred, 0),
        lt(schema.articles.fetchedAt, cutoff),
        lt(schema.articles.publishedAt, cutoff),
      ),
    );
  await db
    .delete(schema.articles)
    .where(
      and(
        eq(schema.articles.feedId, feed.id),
        eq(schema.articles.starred, 0),
        isNull(schema.articles.publishedAt),
        lt(schema.articles.fetchedAt, cutoff),
      ),
    );
}

async function fetchFeed(url: string, signal: AbortSignal): Promise<ParsedFeed> {
  const res = await fetch(url, {
    signal,
    redirect: "follow",
    headers: {
      "user-agent": "Mozilla/5.0 (compatible; MuseNewsCollector/1.0)",
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_FEED_BYTES) throw new Error("フィードが大きすぎます。");
  const xml = new TextDecoder("utf-8").decode(buf);
  return parseFeed(xml);
}

// Parses RSS 2.0, RSS 1.0 (RDF) and Atom into one shape. Throws when the
// document has no channel/feed or no items, so a random HTML page is never
// accepted as a feed.
function parseFeed(xml: string): ParsedFeed {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    trimValues: true,
  });
  const doc = parser.parse(xml) as Record<string, unknown>;

  const rss = asRecord(doc.rss);
  const rdf = asRecord(doc["rdf:RDF"]);
  const atom = asRecord(doc.feed);
  const channel = asRecord(rss?.channel) ?? asRecord(rdf?.channel);
  if (channel) {
    const rawItems = rss ? channel.item : rdf?.item;
    const items = asArray(rawItems).map((raw) => {
      const item = asRecord(raw) ?? {};
      const link = textOf(item.link);
      const guid = textOf(item.guid) || textOf(item["dc:identifier"]) || link;
      return toItem(item, guid, link);
    });
    return {
      title: textOf(channel.title) || "名称未設定のフィード",
      siteUrl: textOf(channel.link) || null,
      items: checkedItems(items),
    };
  }
  if (atom) {
    const items = asArray(atom.entry).map((raw) => {
      const entry = asRecord(raw) ?? {};
      const link = atomLink(entry.link);
      const guid = textOf(entry.id) || link;
      const item: ParsedItem = {
        guid,
        title: textOf(entry.title),
        link,
        summary: cleanSummary(textOf(entry.summary) || textOf(entry.content)),
        publishedAt: parseDate(textOf(entry.published) || textOf(entry.updated)),
      };
      return item;
    });
    return {
      title: textOf(atom.title) || "名称未設定のフィード",
      siteUrl: atomLink(atom.link) || null,
      items: checkedItems(items),
    };
  }
  throw new Error("RSS/Atomフィードとして読み取れませんでした。");
}

function toItem(item: Record<string, unknown>, guid: string, link: string): ParsedItem {
  return {
    guid,
    title: textOf(item.title),
    link,
    summary: cleanSummary(
      textOf(item.description) || textOf(item["content:encoded"]) || textOf(item.summary),
    ),
    publishedAt: parseDate(textOf(item.pubDate) || textOf(item["dc:date"]) || textOf(item.date)),
  };
}

function checkedItems(items: ParsedItem[]): ParsedItem[] {
  const usable = items.filter((i) => i.guid && i.title && i.link).slice(0, MAX_ITEMS_PER_FEED);
  if (usable.length === 0) throw new Error("フィードに記事が見つかりませんでした。");
  return usable;
}

function atomLink(linkValue: unknown): string {
  const links = asArray(linkValue);
  for (const raw of links) {
    const rec = asRecord(raw);
    const href = rec ? textOf(rec["@_href"]) : textOf(raw);
    const rel = rec ? textOf(rec["@_rel"]) : "";
    if (href && (rel === "" || rel === "alternate")) return href;
  }
  const first = links[0];
  const rec = asRecord(first);
  return rec ? textOf(rec["@_href"]) : textOf(first);
}

function parseDate(value: string): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function cleanSummary(value: string): string {
  const text = value
    .replace(/<[^>]*>/g, " ")
    // A summary cut at the old 400-char limit can end inside a tag or inside
    // an entity reference; drop those dangling fragments instead of showing
    // raw markup like `<blockquote cite=…` or `&#x…`.
    .replace(/<[^>]*$/, " ")
    // Drop numeric character-reference fragments wherever they remain after
    // decoding. A summary truncated by the old limit can end mid-entity with
    // the `;` cut off — sometimes followed by the appended ellipsis, so the
    // fragment is not at the very end of the string — and decodeEntities only
    // resolves complete `&#x…;` forms. Any `&#…` still present at this point
    // is undecodable, so remove it outright: a summary must never display
    // the raw strings `&#x` or `&#`.
    .replace(/&#[xX]?[0-9a-fA-F]*;?/g, "")
    // Same for a lone `&` left dangling right before the appended ellipsis
    // or at the very end (the `&` of a cut-off `&amp;` / `&#…;`).
    .replace(/&(?=…|$)/g, "")
    .replace(/&[#a-zA-Z0-9]*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value: unknown): string {
  if (typeof value === "string") return decodeEntities(value.trim());
  if (typeof value === "number") return String(value);
  const rec = asRecord(value);
  if (rec) return textOf(rec["#text"]);
  return "";
}

// Some feeds double-encode their text: the XML parser turns `&amp;#x306F;`
// back into the literal characters `&#x306F;`, which would render as-is.
// Decode numeric character references and the common named entities so
// titles, summaries and feed names always read as plain text. Applied both
// when parsing (new rows are stored clean) and when listing (rows stored
// before this decoding existed are fixed on the way out).
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  middot: "·",
  bull: "•",
  dagger: "†",
  permil: "‰",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  iexcl: "¡",
  iquest: "¿",
};

// Decodes repeatedly until the text stops changing, so double- and
// triple-encoded values (`&amp;#x306F;`, `&amp;amp;#x306F;`) also end up as
// plain text. Bounded so a pathological value cannot loop forever.
function decodeEntities(value: string): string {
  let current = value;
  for (let pass = 0; pass < 5; pass++) {
    if (!current.includes("&")) break;
    const next = decodeEntitiesOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function decodeEntitiesOnce(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isNaN(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}
