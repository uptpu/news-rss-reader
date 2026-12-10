import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";

// Standalone edition: no platform safe-area scrim (the Muse edition
// renders one via its SDK). Kept as a no-op so the layout code is shared.
function SafeAreaTopScrim(_props: { backgroundColor?: string }) {
  return null;
}

type News = ApiResponse<typeof api, "listNews">;
type Feed = News["feeds"][number];
type Article = News["articles"][number];
type BigTopic = News["bigTopics"][number];
type ThemeDigest = NonNullable<News["themeDigest"]>;
type View = "all" | "unread" | "starred";

// Public feeds verified to answer with real RSS on 2026-12-10 (each one was
// fetched and parsed with the server's own code path before being listed).
// They are suggestions only: nothing is followed until the user taps 追加.
// Only publishers' official RSS/Atom feeds are listed. Aggregator search
// feeds (e.g. Google News) are intentionally excluded: their terms are
// written for personal use, not for redistribution through an app.
const SUGGESTION_CATEGORIES: { category: string; feeds: { name: string; note: string; url: string }[] }[] = [
  {
    category: "総合ニュース",
    feeds: [
      { name: "NHKニュース（主要）", note: "NHKの主要ニュース", url: "https://www3.nhk.or.jp/rss/news/cat0.xml" },
      { name: "NHKニュース（社会）", note: "NHKの社会ニュース", url: "https://www3.nhk.or.jp/rss/news/cat1.xml" },
      { name: "Yahoo!ニュース・トピックス（主要）", note: "主要トピックスの見出し", url: "https://news.yahoo.co.jp/rss/topics/top-picks.xml" },
      { name: "時事通信（アクセスランキング）", note: "時事通信の人気記事", url: "https://www.jiji.com/rss/ranking.rdf" },
      { name: "毎日新聞（速報）", note: "毎日新聞の速報ニュース", url: "https://mainichi.jp/rss/etc/mainichi-flash.rss" },
      { name: "NHKニュース（政治）", note: "政治の動きをNHKから", url: "https://www3.nhk.or.jp/rss/news/cat4.xml" },
      { name: "NHKニュース（国際）", note: "世界のニュースをNHKから", url: "https://www3.nhk.or.jp/rss/news/cat6.xml" },
      { name: "はてなブックマーク（人気エントリー）", note: "話題の記事のまとめ", url: "https://b.hatena.ne.jp/hotentry.rss" },
    ],
  },
  {
    category: "テクノロジー・IT",
    feeds: [
      { name: "ITmedia NEWS", note: "IT・テクノロジーの最新記事", url: "https://rss.itmedia.co.jp/rss/2.0/news_bursts.xml" },
      { name: "@IT", note: "ITエンジニア向けの技術情報", url: "https://rss.itmedia.co.jp/rss/2.0/ait.xml" },
      { name: "Publickey", note: "クラウドとITインフラの専門ニュース", url: "https://www.publickey1.jp/atom.xml" },
      { name: "PC Watch", note: "パソコンと周辺機器のニュース", url: "https://pc.watch.impress.co.jp/data/rss/1.0/pcw/feed.rdf" },
      { name: "Internet Watch", note: "ネットとセキュリティの話題", url: "https://internet.watch.impress.co.jp/data/rss/1.0/iw/feed.rdf" },
    ],
  },
  {
    category: "AI",
    feeds: [
      { name: "ITmedia AI＋", note: "AIの最新動向と活用事例", url: "https://rss.itmedia.co.jp/rss/2.0/aiplus.xml" },
      { name: "AINOW", note: "AI専門メディアの記事", url: "https://ainow.ai/feed/" },
    ],
  },
  {
    category: "プログラミング・学び",
    feeds: [
      { name: "Qiita（人気の記事）", note: "エンジニアの人気投稿", url: "https://qiita.com/popular-items/feed" },
      { name: "Zenn（トレンド）", note: "技術記事のトレンド", url: "https://zenn.dev/feed" },
      { name: "DevelopersIO", note: "クラスメソッドの技術ブログ", url: "https://dev.classmethod.jp/feed/" },
      { name: "はてなブックマーク（テクノロジー）", note: "テクノロジー分野の人気エントリー", url: "https://b.hatena.ne.jp/hotentry/it.rss" },
    ],
  },
  {
    category: "ガジェット・スマホ",
    feeds: [
      { name: "GIGAZINE", note: "ネット・科学・ガジェット", url: "https://gigazine.net/news/rss_2.0/" },
      { name: "ケータイ Watch", note: "スマホの新製品と料金プラン", url: "https://k-tai.watch.impress.co.jp/data/rss/1.0/ktw/feed.rdf" },
      { name: "ギズモード・ジャパン", note: "ガジェットとテクノロジーの話題", url: "https://www.gizmodo.jp/index.xml" },
      { name: "AV Watch", note: "家電・オーディオ・映像機器のニュース", url: "https://av.watch.impress.co.jp/data/rss/1.0/avw/feed.rdf" },
    ],
  },
  {
    category: "経済・ビジネス",
    feeds: [
      { name: "NHKニュース（経済）", note: "経済の動きをNHKから", url: "https://www3.nhk.or.jp/rss/news/cat5.xml" },
      { name: "東洋経済オンライン", note: "経済・ビジネスの読み物", url: "https://toyokeizai.net/list/feed/rss" },
    ],
  },
  {
    category: "マネー・ファイナンス",
    feeds: [
      { name: "MONEY PLUS", note: "家計・税金・制度をわかりやすく", url: "https://media.moneyforward.com/feeds/index" },
      { name: "LIMO（くらしとお金）", note: "年金・貯蓄など、くらしとお金のニュース", url: "https://limo.media/list/feed/rss" },
      { name: "ファイナンシャルフィールド", note: "家計の疑問をFP目線で解説", url: "https://financial-field.com/feed" },
      { name: "ZUU online", note: "投資・資産運用の総合メディア", url: "https://zuuonline.com/feed" },
    ],
  },
  {
    category: "働き方・キャリア",
    feeds: [
      { name: "ITmedia ビジネスオンライン", note: "働き方とビジネスの話題", url: "https://rss.itmedia.co.jp/rss/2.0/business.xml" },
      { name: "PRESIDENT Online", note: "仕事とマネーの読み物", url: "https://president.jp/list/rss" },
    ],
  },
  {
    category: "科学",
    feeds: [
      { name: "NHKニュース（科学・医療）", note: "科学と医療のニュース", url: "https://www3.nhk.or.jp/rss/news/cat3.xml" },
      { name: "sorae", note: "宇宙・天文のニュース", url: "https://sorae.info/feed" },
    ],
  },
  {
    category: "生活・節約・ライフハック",
    feeds: [
      { name: "ライフハッカー日本版", note: "暮らしと仕事の工夫", url: "https://www.lifehacker.jp/index.xml" },
    ],
  },
  {
    category: "エンタメ・スポーツ",
    feeds: [
      { name: "NHKニュース（文化・エンタメ）", note: "文化とエンタメのニュース", url: "https://www3.nhk.or.jp/rss/news/cat2.xml" },
      { name: "NHKニュース（スポーツ）", note: "スポーツの結果と話題", url: "https://www3.nhk.or.jp/rss/news/cat7.xml" },
      { name: "はてなブックマーク（エンタメ）", note: "エンタメ分野の人気エントリー", url: "https://b.hatena.ne.jp/hotentry/entertainment.rss" },
    ],
  },
];

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

function dayKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(iso) === dayKey(today.toISOString())) return "今日";
  if (dayKey(iso) === dayKey(yesterday.toISOString())) return "昨日";
  return `${d.getMonth() + 1}月${d.getDate()}日（${WEEKDAYS[d.getDay()]}）`;
}

function timeLabel(article: Article): string {
  const iso = article.publishedAt ?? article.fetchedAt;
  const d = new Date(iso);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return dayKey(iso) === dayKey(new Date().toISOString())
    ? `${hh}:${mm}`
    : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function App() {
  const queryClient = useQueryClient();
  const news = useQuery({ queryKey: ["news"], queryFn: () => api.listNews({ limit: 200 }) });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["news"] });

  const [view, setView] = useState<View>("all");
  // Read articles are hidden from the list by default; this toggle (OFF at
  // first) brings them back. Read state itself is kept on the server, so
  // nothing is deleted — this only controls visibility.
  const [showRead, setShowRead] = useState(false);
  const [feedFilter, setFeedFilter] = useState<number | null>(null);
  // Feed-filter chips start collapsed; the open/closed choice is remembered
  // on this device so it survives reopening the page.
  const [feedFilterOpen, setFeedFilterOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("feed-filter-open") === "1";
    } catch {
      return false;
    }
  });
  const toggleFeedFilterOpen = () => {
    setFeedFilterOpen((open) => {
      try {
        window.localStorage.setItem("feed-filter-open", open ? "0" : "1");
      } catch {
        // Storage unavailable: the toggle still works for this session.
      }
      return !open;
    });
  };
  const [notice, setNotice] = useState("");
  const [refreshError, setRefreshError] = useState("");

  const refresh = useMutation({
    mutationFn: () => api.refreshFeeds({}),
    onSuccess: (result) => {
      const failed = Object.values(result.status.items).filter((i) => i.error).length;
      setRefreshError(
        failed > 0
          ? `${failed}件のフィードを取得できませんでした。前回までの記事はそのまま残っています。`
          : "",
      );
    },
    onError: () => setRefreshError("更新できませんでした。通信状態を確認して、もう一度お試しください。"),
    onSettled: invalidate,
  });

  const setState = useMutation({
    mutationFn: (args: { id: number; isRead?: boolean; starred?: boolean }) => api.setArticleState(args),
    // Optimistic update: marking an article read removes it from the list
    // right away, without waiting for the server round-trip.
    onMutate: (args) => {
      queryClient.setQueryData<News>(["news"], (old) =>
        old
          ? {
              ...old,
              articles: old.articles.map((a) =>
                a.id === args.id
                  ? {
                      ...a,
                      isRead: args.isRead ?? a.isRead,
                      starred: args.starred ?? a.starred,
                    }
                  : a,
              ),
            }
          : old,
      );
    },
    onError: () => {},
    onSettled: invalidate,
  });

  const markAllRead = useMutation({
    mutationFn: () => api.markAllRead({}),
    // Same idea: every article leaves the list immediately.
    onMutate: () => {
      queryClient.setQueryData<News>(["news"], (old) =>
        old
          ? { ...old, articles: old.articles.map((a) => ({ ...a, isRead: true })) }
          : old,
      );
    },
    onError: () => {},
    onSettled: invalidate,
  });

  // 興味なし (dismiss): the article is deleted on the server and a
  // dismissal record blocks it from coming back on refresh. The last
  // dismissal stays undoable while its banner is on screen.
  const [lastDismissed, setLastDismissed] = useState<{ dismissedId: number; title: string } | null>(
    null,
  );
  const dismissTimer = useRef<number | null>(null);
  const clearDismissTimer = () => {
    if (dismissTimer.current !== null) {
      window.clearTimeout(dismissTimer.current);
      dismissTimer.current = null;
    }
  };
  useEffect(() => clearDismissTimer, []);

  const dismiss = useMutation({
    mutationFn: (id: number) => api.dismissArticle({ id }),
    onMutate: (id) => {
      // Gone from the list the moment the button is tapped.
      queryClient.setQueryData<News>(["news"], (old) =>
        old ? { ...old, articles: old.articles.filter((a) => a.id !== id) } : old,
      );
    },
    onSuccess: (result) => {
      clearDismissTimer();
      setLastDismissed({ dismissedId: result.dismissedId, title: result.title });
      dismissTimer.current = window.setTimeout(() => setLastDismissed(null), 10_000);
    },
    onError: () => setNotice("記事を削除できませんでした。もう一度お試しください。"),
    onSettled: invalidate,
  });

  const undoDismiss = useMutation({
    mutationFn: (dismissedId: number) => api.undoDismiss({ dismissedId }),
    onSuccess: () => {
      clearDismissTimer();
      setLastDismissed(null);
    },
    onError: () => setNotice("元に戻せませんでした。"),
    onSettled: invalidate,
  });

  const data = news.data;
  const articles = useMemo(() => {
    let list = data?.articles ?? [];
    if (feedFilter !== null) list = list.filter((a) => a.feedId === feedFilter);
    if (view === "unread") list = list.filter((a) => !a.isRead);
    if (view === "starred") {
      // Starred articles stay reachable here even after being read, so the
      // starred view is exempt from the hide-read rule below.
      list = list.filter((a) => a.starred);
    } else if (view === "all" && !showRead) {
      list = list.filter((a) => !a.isRead);
    }
    return list;
  }, [data, feedFilter, view, showRead]);

  // True when the current feed filter has articles but every one of them is
  // read and currently hidden — used for the empty-list message.
  const allReadHidden = useMemo(() => {
    if (view !== "all" || showRead) return false;
    const base = (data?.articles ?? []).filter(
      (a) => feedFilter === null || a.feedId === feedFilter,
    );
    return base.length > 0 && base.every((a) => a.isRead);
  }, [data, feedFilter, view, showRead]);

  // Big topics (大きな話題) are computed on the server from the last 48
  // hours across all feeds. Here they are only filtered by what the
  // current view would hide anyway: in a view that hides read articles,
  // a topic whose articles are all read is not pushed back in; under a
  // single-feed filter only topics that feed takes part in stay; the
  // starred view is a personal list, so topics stay out of it.
  const visibleBigTopics = useMemo<BigTopic[]>(() => {
    if (!data || view === "starred") return [];
    let topics = data.bigTopics ?? [];
    if (feedFilter !== null) topics = topics.filter((t) => t.feedIds.includes(feedFilter));
    const hidesRead = view === "unread" || (view === "all" && !showRead);
    if (hidesRead) topics = topics.filter((t) => t.unreadCount > 0);
    return topics;
  }, [data, view, feedFilter, showRead]);

  const groups = useMemo(() => {
    const out: { label: string; items: Article[] }[] = [];
    for (const article of articles) {
      const label = dayLabel(article.publishedAt ?? article.fetchedAt);
      const last = out[out.length - 1];
      if (last && last.label === label) last.items.push(article);
      else out.push({ label, items: [article] });
    }
    return out;
  }, [articles]);

  // Reading tendencies come from the server (read/starred counts per
  // catalog category, starred weighted ×3). Categories are reordered by
  // score — ties and zero-score categories keep the catalog order — and
  // the top categories drive the 「あなたの傾向から」 picks.
  const tendencyByCategory = useMemo(() => {
    const map = new Map<
      string,
      { readCount: number; starredCount: number; dismissedCount: number; score: number }
    >();
    for (const t of data?.tendencies ?? []) {
      map.set(t.category, {
        readCount: t.readCount,
        starredCount: t.starredCount,
        dismissedCount: t.dismissedCount,
        score: t.score,
      });
    }
    return map;
  }, [data]);

  const sortedSuggestionCategories = useMemo(
    () =>
      SUGGESTION_CATEGORIES.map((group, index) => ({ group, index })).sort((a, b) => {
        const scoreA = tendencyByCategory.get(a.group.category)?.score ?? 0;
        const scoreB = tendencyByCategory.get(b.group.category)?.score ?? 0;
        return scoreB - scoreA || a.index - b.index;
      }).map((entry) => entry.group),
    [tendencyByCategory],
  );

  const topTendencies = useMemo(
    () =>
      [...(data?.tendencies ?? [])]
        .filter((t) => t.score > 0)
        .sort((a, b) => b.score - a.score),
    [data],
  );

  // Any recorded signal at all (read, starred, or dismissed) — used to
  // decide whether the tendency block shows counts or just guidance.
  const hasAnySignal = useMemo(
    () =>
      (data?.tendencies ?? []).some(
        (t) => t.readCount > 0 || t.starredCount > 0 || t.dismissedCount > 0,
      ),
    [data],
  );

  // Categories with a signal, best score first — shown as the stated
  // basis in the tendency block, dismissed counts included.
  const signalTendencies = useMemo(
    () =>
      [...(data?.tendencies ?? [])]
        .filter((t) => t.readCount > 0 || t.starredCount > 0 || t.dismissedCount > 0)
        .sort((a, b) => b.score - a.score),
    [data],
  );

  // Unadded feeds from the best-read categories, in tendency order.
  const tendencyPicks = useMemo(() => {
    const addedUrls = new Set((data?.feeds ?? []).map((f) => f.url));
    const picks: {
      category: string;
      readCount: number;
      starredCount: number;
      dismissedCount: number;
      feed: { name: string; note: string; url: string };
    }[] = [];
    for (const t of topTendencies) {
      const group = SUGGESTION_CATEGORIES.find((g) => g.category === t.category);
      if (!group) continue;
      for (const feed of group.feeds) {
        if (addedUrls.has(feed.url)) continue;
        picks.push({
          category: t.category,
          readCount: t.readCount,
          starredCount: t.starredCount,
          dismissedCount: t.dismissedCount,
          feed,
        });
        if (picks.length >= 8) return picks;
      }
    }
    return picks;
  }, [data, topTendencies]);

  // Diversity pick: one unadded feed from a rarely-read category, rotated
  // daily so the same category is not pushed every time. This is the
  // counterweight to the tendency picks above — tendencies reorder and
  // spotlight, they never narrow what is available.
  const diversityPick = useMemo(() => {
    const addedUrls = new Set((data?.feeds ?? []).map((f) => f.url));
    const tendencyUrls = new Set(tendencyPicks.map((p) => p.feed.url));
    const candidates = SUGGESTION_CATEGORIES.map((group) => {
      const t = tendencyByCategory.get(group.category);
      return {
        category: group.category,
        score: t?.score ?? 0,
        readCount: t?.readCount ?? 0,
        starredCount: t?.starredCount ?? 0,
        dismissedCount: t?.dismissedCount ?? 0,
        unadded: group.feeds.filter((f) => !addedUrls.has(f.url) && !tendencyUrls.has(f.url)),
      };
      // A category the user keeps dismissing is not a diversity pick:
      // surfacing it again would fight the explicit 興味なし signal.
    }).filter((c) => c.unadded.length > 0 && !(c.dismissedCount >= 3 && c.score < 0));
    if (candidates.length === 0) return null;
    const sorted = [...candidates].sort((a, b) => a.score - b.score);
    const pool = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 2)));
    const dayNumber = Math.floor(Date.now() / 86_400_000);
    const chosen = pool[dayNumber % pool.length];
    if (!chosen) return null;
    const feed = chosen.unadded[dayNumber % chosen.unadded.length];
    if (!feed) return null;
    return {
      category: chosen.category,
      readCount: chosen.readCount,
      starredCount: chosen.starredCount,
      dismissedCount: chosen.dismissedCount,
      feed,
    };
  }, [data, tendencyByCategory, tendencyPicks]);

  const totalSuggestionCount = useMemo(
    () => SUGGESTION_CATEGORIES.reduce((sum, g) => sum + g.feeds.length, 0),
    [],
  );

  const unreadTotal = (data?.articles ?? []).filter((a) => !a.isRead).length;
  const today = new Date();
  const dateLine = `${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日（${WEEKDAYS[today.getDay()]}）`;

  return (
    <div className="min-h-screen bg-[var(--bg)] font-sans text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />

      <main className="mx-auto w-full max-w-2xl px-4 pb-28">
        {/* Morning edition header */}
        <header className="pt-4 pb-4">
          <p className="text-sm font-medium text-[var(--accent)]">{dateLine}</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            {data
              ? unreadTotal > 0
                ? `未読の記事が ${unreadTotal} 件あります。`
                : "未読の記事はありません。"
              : " "}
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => refresh.mutate()}
              disabled={refresh.isPending || !data || data.feeds.length === 0}
              className="rounded-[8px] bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
            >
              {refresh.isPending ? "更新中…" : "今すぐ更新"}
            </button>
            {unreadTotal > 0 && (
              <button
                type="button"
                onClick={() => markAllRead.mutate()}
                disabled={markAllRead.isPending}
                className="rounded-[8px] border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                すべて既読にする
              </button>
            )}
          </div>
          {refresh.isPending && (
            <p role="status" className="mt-2 text-sm text-[var(--dim)]">
              フィードを取得しています（1件あたり最大15秒）。終わるまでこのままお待ちください。
            </p>
          )}
          {refreshError && (
            <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
              {refreshError}{" "}
              <button type="button" onClick={() => refresh.mutate()} className="font-bold underline">
                再試行
              </button>
            </p>
          )}
          {data && <RefreshNote data={data} />}
        </header>

        {news.isPending && (
          <p role="status" className="py-10 text-center text-sm text-[var(--dim)]">
            読み込み中…
          </p>
        )}
        {news.error && (
          <div className="py-10 text-center">
            <p className="text-sm">ニュースリストを読み込めませんでした。</p>
            <button
              type="button"
              onClick={() => news.refetch()}
              className="mt-3 rounded-[8px] border border-[var(--border)] px-4 py-2 text-sm font-bold"
            >
              もう一度読み込む
            </button>
          </div>
        )}

        {data && data.feeds.length === 0 && (
          <section className="rounded-[8px] bg-[var(--surface-alt)] px-4 py-5">
            <h2 className="font-serif text-[14.4px] font-bold">まだフィードがありません</h2>
            <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
              読みたいサイトのRSSフィードを追加すると、毎朝ここに新しい記事が集まります。下の「おすすめフィード」から追加するか、「フィードの管理」でURLを貼ってください。
            </p>
          </section>
        )}

        {data && data.feeds.length > 0 && (
          <section id="articles" aria-label="記事一覧" className="scroll-mt-4">
            {/* Filters: fixed 2 rows × 3 buttons, evenly wide, so every
                label stays on a single line even at 360px. State is shown
                by color inversion only — no ON/OFF text.
                Row 1: すべて ｜ 未読のみ ｜ 既読を表示
                Row 2: 全フィード ｜ フィード別 ｜ スター付き */}
            <div className="grid grid-cols-3 gap-2" role="group" aria-label="記事の絞り込み">
              <FilterChip equal label="すべて" active={view === "all"} onClick={() => setView("all")} />
              <FilterChip equal label="未読のみ" active={view === "unread"} onClick={() => setView("unread")} />
              <FilterChip equal label="既読を表示" active={showRead} onClick={() => setShowRead(!showRead)} />
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2" role="group" aria-label="フィードとスターの絞り込み">
              <FilterChip equal label="全フィード" active={feedFilter === null} onClick={() => setFeedFilter(null)} />
              <button
                type="button"
                aria-expanded={feedFilterOpen}
                aria-controls="feed-filter-chips"
                aria-label="フィード別で絞り込む"
                onClick={toggleFeedFilterOpen}
                className={`min-w-0 whitespace-nowrap rounded-[8px] px-1 py-1.5 text-center text-[13px] font-medium ${
                  feedFilterOpen
                    ? "bg-[var(--text)] text-[var(--bg)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                フィード別
                <span aria-hidden="true" className="ml-1 text-[10px]">{feedFilterOpen ? "▲" : "▼"}</span>
              </button>
              <FilterChip
                equal
                label="スター付き"
                active={view === "starred"}
                onClick={() => setView(view === "starred" ? "all" : "starred")}
              />
            </div>
            {feedFilter !== null && (
              <p className="mt-1.5 text-sm text-[var(--dim)] [overflow-wrap:anywhere]">
                選択中：{data.feeds.find((f) => f.id === feedFilter)?.name ?? ""}
              </p>
            )}
            {feedFilterOpen && (
              <div id="feed-filter-chips" className="mt-2 flex flex-wrap gap-2" role="group" aria-label="フィードで絞り込み">
                {data.feeds.map((feed) => (
                  <FilterChip
                    key={feed.id}
                    label={feed.name}
                    active={feedFilter === feed.id}
                    onClick={() => setFeedFilter(feedFilter === feed.id ? null : feed.id)}
                  />
                ))}
              </div>
            )}

            {visibleBigTopics.length > 0 && (
              <section aria-label="大きな話題" className="mt-5">
                <h2 className="font-serif text-[14.4px] font-bold">大きな話題</h2>
                <p className="mt-0.5 text-sm text-[var(--dim)]">
                  複数の報道系フィードが取り上げている話題を、上に表示しています。
                </p>
                <div className="mt-3 space-y-3">
                  {visibleBigTopics.map((topic) => {
                    const rep = data.articles.find((a) => a.id === topic.articleId);
                    return (
                      <article
                        key={topic.articleId}
                        className="rounded-[8px] border-2 border-[var(--accent)] bg-[var(--surface)] px-4 py-3"
                      >
                        <p className="text-xs font-bold text-[var(--accent)]">
                          {topic.mediaCount}媒体が報道（うち報道系{topic.reportingCount}媒体）
                        </p>
                        <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">
                          {topic.mediaNames.join("／")}
                        </p>
                        <a
                          href={topic.link}
                          target="_blank"
                          rel="noreferrer"
                          onClick={() => {
                            if (rep && !rep.isRead) setState.mutate({ id: rep.id, isRead: true });
                          }}
                          className="mt-1 block font-serif text-[16px] font-bold leading-snug [overflow-wrap:anywhere]"
                        >
                          {topic.title}
                        </a>
                        <p className="mt-1 text-xs text-[var(--dim)]">
                          代表記事：{topic.feedName}
                          {rep ? ` ・ ${timeLabel(rep)}` : ""}
                        </p>
                        {rep && (
                          <div className="mt-1 flex gap-1">
                            <button
                              type="button"
                              onClick={() => setState.mutate({ id: rep.id, starred: !rep.starred })}
                              aria-pressed={rep.starred}
                              aria-label={rep.starred ? `「${rep.title}」のスターを外す` : `「${rep.title}」にスターを付ける`}
                              className="rounded-[8px] px-2 py-1 text-base"
                            >
                              <span className={rep.starred ? "text-[var(--accent)]" : "text-[var(--dim)]"}>
                                {rep.starred ? "★" : "☆"}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setState.mutate({ id: rep.id, isRead: !rep.isRead })}
                              className="rounded-[8px] px-2 py-1 text-sm text-[var(--dim)]"
                            >
                              {rep.isRead ? "未読に戻す" : "既読にする"}
                            </button>
                            <button
                              type="button"
                              onClick={() => dismiss.mutate(rep.id)}
                              aria-label={`「${rep.title}」に興味なし（削除）`}
                              className="ml-auto flex items-center gap-1 rounded-[8px] px-2 py-1 text-sm text-[var(--dim)]"
                            >
                              <svg
                                aria-hidden="true"
                                width="15"
                                height="15"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M3 6h18" />
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                              </svg>
                              興味なし
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            )}

            <ThemeDigestSection
              digest={data.themeDigest}
              articles={data.articles}
              onOpenArticle={(id) => setState.mutate({ id, isRead: true })}
            />

            {articles.length === 0 && (
              <p className="py-8 text-center text-sm text-[var(--dim)]">
                {view === "unread"
                  ? "未読の記事はありません。"
                  : view === "starred"
                    ? "スターを付けた記事はまだありません。記事の右の☆で付けられます。"
                    : allReadHidden
                      ? "表示できる未読の記事はありません。既読の記事は「既読を表示」を押すと出てきます。"
                      : "まだ記事がありません。「今すぐ更新」を押すと、フィードから記事を取りに行きます。"}
              </p>
            )}

            {groups.map((group) => (
              <div key={group.label} className="mt-6">
                <h2 className="border-b-2 border-[var(--text)] pb-1 font-serif text-[12.8px] font-bold">
                  {group.label}
                </h2>
                <ul>
                  {group.items.map((article) => (
                    <ArticleRow
                      key={article.id}
                      article={article}
                      failed={Boolean(data.status.items[`feed-${article.feedId}`]?.error)}
                      onToggleRead={() => setState.mutate({ id: article.id, isRead: !article.isRead })}
                      onToggleStar={() => setState.mutate({ id: article.id, starred: !article.starred })}
                      onDismiss={() => dismiss.mutate(article.id)}
                      onOpen={() => {
                        if (!article.isRead) setState.mutate({ id: article.id, isRead: true });
                      }}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </section>
        )}

        {data && (
          <FeedManager
            feeds={data.feeds}
            status={data.status}
            notice={notice}
            setNotice={setNotice}
            onChanged={invalidate}
          />
        )}

        <section id="suggest" aria-label="おすすめフィード" className="mt-10 scroll-mt-4">
          <h2 className="font-serif text-[16px] font-bold">おすすめフィード</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            動作を確認した公開フィードです。気になるものを追加すると、あなたのリストに入ります。
          </p>

          {/* Tendency picks: fed by the read/star actions themselves, so
              marking an article read is also how the user teaches the
              suggestions what they actually read. */}
          <div className="mt-5 rounded-[8px] bg-[var(--surface-alt)] px-4 py-4">
            <h3 className="text-[12.8px] font-bold">あなたの傾向から</h3>
            <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
              傾向は並び替えと先頭表示だけに使います。おすすめが消えることはなく、全{totalSuggestionCount}
              件のフィードはいつでも下のカテゴリ一覧から追加できます。
            </p>
            {!hasAnySignal ? (
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                既読にすると、よく読むカテゴリのおすすめがここに出ます。記事を読み終えて「既読にする」を押したり、気になる記事にスターを付けたりすると、そのカテゴリのまだ追加していないフィードが優先的に表示されます。全く興味のない記事は「興味なし」で消すと、そのカテゴリは優先度が下がります。
              </p>
            ) : (
              <>
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  {signalTendencies.slice(0, 3).map((t) => (
                    <li key={t.category} className="text-sm text-[var(--dim)]">
                      <span className="font-bold text-[var(--text)]">{t.category}</span>
                      ：既読 {t.readCount} 件・スター {t.starredCount} 件
                      {t.dismissedCount > 0 && <>・興味なし {t.dismissedCount} 件</>}
                    </li>
                  ))}
                </ul>
                {tendencyPicks.length === 0 ? (
                  <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                    {topTendencies.length === 0
                      ? "いま優先表示できるカテゴリはありません。「興味なし」が多いカテゴリは優先度が下がっています。下のカテゴリ一覧はそのまま全部残っています。"
                      : "よく読むカテゴリのフィードは、すべて追加済みです。下のカテゴリ一覧から他の分野もどうぞ。"}
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-[var(--border)]">
                    {tendencyPicks.map((pick) => (
                      <li key={pick.feed.url} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3">
                        <div className="min-w-0 flex-1 basis-48">
                          <p className="font-medium">{pick.feed.name}</p>
                          <p className="text-sm text-[var(--dim)]">{pick.feed.note}</p>
                          <p className="mt-0.5 text-xs text-[var(--dim)]">
                            {pick.category}をよく読んでいます（既読 {pick.readCount} 件・スター {pick.starredCount} 件
                            {pick.dismissedCount > 0 && <>・興味なし {pick.dismissedCount} 件</>}）
                          </p>
                        </div>
                        <AddFeedButton
                          url={pick.feed.url}
                          label={`${pick.feed.name}を追加`}
                          onDone={setNotice}
                          onChanged={invalidate}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {diversityPick && (
              <div className="mt-4 border-t border-[var(--border)] pt-3">
                <h4 className="text-[11.2px] font-bold">いつもと違うカテゴリから</h4>
                <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">
                  偏りを防ぐため、あまり読んでいないカテゴリから日替わりで1件出しています。
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="font-medium">{diversityPick.feed.name}</p>
                    <p className="text-sm text-[var(--dim)]">{diversityPick.feed.note}</p>
                    <p className="mt-0.5 text-xs text-[var(--dim)]">
                      いつもと違うカテゴリから：{diversityPick.category}（既読 {diversityPick.readCount}{" "}
                      件・スター {diversityPick.starredCount} 件
                      {diversityPick.dismissedCount > 0 && <>・興味なし {diversityPick.dismissedCount} 件</>}）
                    </p>
                  </div>
                  <AddFeedButton
                    url={diversityPick.feed.url}
                    label={`${diversityPick.feed.name}を追加`}
                    onDone={setNotice}
                    onChanged={invalidate}
                  />
                </div>
              </div>
            )}
          </div>

          {sortedSuggestionCategories.map((group) => (
            <div key={group.category} className="mt-5">
              <h3 className="border-b border-[var(--border)] pb-1 text-[12.8px] font-bold">
                {group.category}
                {(() => {
                  const t = tendencyByCategory.get(group.category);
                  return t && (t.readCount > 0 || t.starredCount > 0 || t.dismissedCount > 0) ? (
                    <span className="ml-2 text-xs font-medium text-[var(--dim)]">
                      既読 {t.readCount} 件・スター {t.starredCount} 件
                      {t.dismissedCount > 0 && <>・興味なし {t.dismissedCount} 件</>}
                    </span>
                  ) : null;
                })()}
              </h3>
              <ul className="divide-y divide-[var(--border)]">
                {group.feeds.map((s) => {
                  const added = data?.feeds.some((f) => f.url === s.url) ?? false;
                  return (
                    <li key={s.url} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3">
                      <div className="min-w-0 flex-1 basis-48">
                        <p className="font-medium">{s.name}</p>
                        <p className="text-sm text-[var(--dim)]">{s.note}</p>
                      </div>
                      {added ? (
                        <span className="text-sm font-medium text-[var(--dim)]">追加済み</span>
                      ) : (
                        <AddFeedButton url={s.url} label={`${s.name}を追加`} onDone={setNotice} onChanged={invalidate} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
      </main>

      {/* Undo banner for the last 興味なし dismissal. Sits above the
          bottom navigation and clears itself after a few seconds; the
          dismissal itself (and its blocklist entry) stays until undone. */}
      {lastDismissed && (
        <div
          role="status"
          className="fixed inset-x-0 bottom-14 z-10 border-t border-[var(--border)] bg-[var(--surface-alt)] pb-safe"
        >
          <div className="mx-auto flex w-full max-w-2xl flex-nowrap items-center gap-2 px-3 py-1">
            <p className="min-w-0 flex-1 truncate text-xs">
              「{lastDismissed.title}」を削除しました
            </p>
            <button
              type="button"
              onClick={() => undoDismiss.mutate(lastDismissed.dismissedId)}
              disabled={undoDismiss.isPending}
              className="shrink-0 whitespace-nowrap rounded-[8px] bg-[var(--text)] px-2.5 py-1 text-xs font-bold text-[var(--bg)] disabled:opacity-50"
            >
              元に戻す
            </button>
            <button
              type="button"
              aria-label="削除の通知を閉じる"
              onClick={() => {
                clearDismissTimer();
                setLastDismissed(null);
              }}
              className="shrink-0 whitespace-nowrap rounded-[8px] px-1.5 py-1 text-xs text-[var(--dim)]"
            >
              閉じる
            </button>
          </div>
        </div>
      )}

      {/* Bottom jump navigation (fixed, per the user's standing rule) */}
      <nav
        aria-label="ページ内ジャンプ"
        className="fixed inset-x-0 bottom-0 border-t border-[var(--border)] bg-[var(--bg)] pb-safe"
      >
        <div className="mx-auto flex w-full max-w-2xl">
          <JumpLink href="#articles" label="記事" />
          <JumpLink href="#feeds" label="フィード管理" />
          <JumpLink href="#suggest" label="おすすめ" />
        </div>
      </nav>
    </div>
  );
}

function ThemeDigestSection({
  digest,
  articles,
  onOpenArticle,
}: {
  digest: ThemeDigest | null;
  articles: Article[];
  onOpenArticle: (id: number) => void;
}) {
  const byId = new Map(articles.map((a) => [a.id, a]));
  const speechSupported =
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof SpeechSynthesisUtterance !== "undefined";
  const [speakingTheme, setSpeakingTheme] = useState<number | null>(null);
  const speechTokenRef = useRef(0);

  // Stop any speech when this section unmounts.
  useEffect(() => {
    return () => {
      speechTokenRef.current += 1;
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    };
  }, []);

  const toggleSpeech = (theme: ThemeDigest["themes"][number], ti: number) => {
    if (!speechSupported) return;
    const token = speechTokenRef.current + 1;
    speechTokenRef.current = token;
    window.speechSynthesis.cancel();
    if (speakingTheme === ti) {
      setSpeakingTheme(null);
      return;
    }
    // Read the theme name, then each sub-heading and its points.
    // Emoji and source-article links are not read aloud.
    const parts: string[] = [theme.name];
    for (const group of theme.groups) {
      if (group.heading.trim()) parts.push(group.heading);
      for (const point of group.points) {
        if (point.text.trim()) parts.push(point.text);
      }
    }
    // One utterance per part: a single long utterance can be cut off
    // partway by some browsers.
    parts.forEach((part, i) => {
      const text = /[。．.!！?？]$/.test(part.trim()) ? part.trim() : `${part.trim()}。`;
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "ja-JP";
      utterance.rate = 1.2;
      if (i === parts.length - 1) {
        utterance.onend = () => {
          if (speechTokenRef.current === token) setSpeakingTheme(null);
        };
        utterance.onerror = () => {
          if (speechTokenRef.current === token) setSpeakingTheme(null);
        };
      }
      window.speechSynthesis.speak(utterance);
    });
    setSpeakingTheme(ti);
  };
  const generatedLabel = digest
    ? (() => {
        const d = new Date(digest.generatedAt);
        return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
          d.getMinutes(),
        ).padStart(2, "0")}`;
      })()
    : null;
  return (
    <section aria-label="テーマ別まとめ" className="mt-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="font-serif text-[16px] font-bold">テーマ別まとめ</h2>
        <span className="ml-auto text-xs text-[var(--dim)]">毎朝5時台に自動生成</span>
      </div>
      {digest && (
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {generatedLabel} に作成 ・ 未読 {digest.articleCount} 件から
        </p>
      )}
      {!digest && (
        <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
          未読記事の内容から主なテーマを5つまで作り、要点をまとめます。毎朝5時台に自動で作られます。
        </p>
      )}
      {digest && (
        <div className="mt-2">
          {digest.themes.map((theme, ti) => (
            <div key={`${theme.name}-${ti}`} className="border-t border-[var(--border)] py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <h3 className="min-w-0 flex-1 font-serif text-[16px] font-bold leading-snug [overflow-wrap:anywhere]">
                  <span aria-hidden="true" className="mr-1">{theme.emoji}</span>
                  {theme.name}
                </h3>
                {speechSupported && (
                  <button
                    type="button"
                    onClick={() => toggleSpeech(theme, ti)}
                    aria-pressed={speakingTheme === ti}
                    aria-label={
                      speakingTheme === ti
                        ? `「${theme.name}」の読み上げを停止`
                        : `「${theme.name}」を読み上げる`
                    }
                    className={`ml-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-[8px] ${
                      speakingTheme === ti
                        ? "bg-[var(--text)] text-[var(--bg)]"
                        : "bg-[var(--surface-alt)] text-[var(--dim)]"
                    }`}
                  >
                    <svg
                      aria-hidden="true"
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      {speakingTheme === ti ? (
                        <rect x="6" y="6" width="12" height="12" rx="1" fill="currentColor" stroke="none" />
                      ) : (
                        <>
                          <path d="M11 5 6 9H3v6h3l5 4z" />
                          <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                          <path d="M18.5 5.5a9.5 9.5 0 0 1 0 13" />
                        </>
                      )}
                    </svg>
                  </button>
                )}
              </div>
              {theme.groups.map((group, gi) => (
                <div key={`${group.heading}-${gi}`} className="mt-2">
                  <h4 className="text-[12.8px] font-bold text-[var(--dim)]">{group.heading}</h4>
                  <ul className="mt-1 list-disc space-y-1.5 pl-5">
                    {group.points.map((point, pi) => (
                      <li key={pi} className="text-[13px] leading-relaxed">
                        {point.text}
                        {point.articleIds.some((id) => byId.has(id)) && (
                          <span className="mt-0.5 block">
                            {point.articleIds
                              .map((id) => byId.get(id))
                              .filter((a): a is Article => Boolean(a))
                              .map((a) => (
                                <a
                                  key={a.id}
                                  href={a.link}
                                  target="_blank"
                                  rel="noreferrer"
                                  onClick={() => {
                                    if (!a.isRead) onOpenArticle(a.id);
                                  }}
                                  className="mr-2 inline-block max-w-full truncate align-bottom text-xs text-[var(--dim)] underline decoration-[var(--border)] underline-offset-2"
                                >
                                  元記事：{a.title}
                                </a>
                              ))}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function RefreshNote({ data }: { data: News }) {
  const stamps = Object.values(data.status.items)
    .map((i) => i.asOf)
    .filter((v): v is string => Boolean(v))
    .sort();
  const latest = stamps[stamps.length - 1];
  if (!latest) return null;
  const d = new Date(latest);
  return (
    <p className="mt-2 text-xs text-[var(--dim)]">
      最終更新：{d.getMonth() + 1}月{d.getDate()}日 {String(d.getHours()).padStart(2, "0")}:
      {String(d.getMinutes()).padStart(2, "0")}
    </p>
  );
}

function FilterChip({
  label,
  active,
  onClick,
  equal = false,
  compact = false,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  equal?: boolean;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`rounded-[8px] font-medium ${
        equal
          ? "min-w-0 flex-1 whitespace-nowrap px-1 py-1.5 text-center text-[13px]"
          : compact
            ? "shrink-0 whitespace-nowrap px-2 py-1.5 text-[13px]"
            : "max-w-full px-3 py-1.5 text-left text-sm [overflow-wrap:anywhere]"
      } ${
        active
          ? "bg-[var(--text)] text-[var(--bg)]"
          : "bg-[var(--surface-alt)] text-[var(--dim)]"
      }`}
    >
      {label}
    </button>
  );
}

function JumpLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      className="flex min-h-[3rem] flex-1 items-center justify-center text-sm font-bold text-[var(--text)]"
    >
      {label}
    </a>
  );
}

function ArticleRow({
  article,
  failed,
  onToggleRead,
  onToggleStar,
  onDismiss,
  onOpen,
}: {
  article: Article;
  failed: boolean;
  onToggleRead: () => void;
  onToggleStar: () => void;
  onDismiss: () => void;
  onOpen: () => void;
}) {
  // Right swipe = 興味なし. The gesture calls the very same onDismiss
  // as the 興味なし button, so the deletion, the dismissal record, the
  // negative tendency signal and the undo banner are identical by
  // construction. The card follows the finger while an accent layer
  // with a trash mark is revealed underneath; releasing below the
  // threshold slides the card back. Vertical movement wins over the
  // gesture (touch-pan-y keeps vertical scrolling native, and a
  // mostly-vertical drag cancels the swipe), and a click that ends a
  // real drag is swallowed so titles/buttons are never fired by a
  // swipe.
  const SWIPE_THRESHOLD = 88;
  const [offsetX, setOffsetX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef({ startX: 0, startY: 0, locked: false, active: false });
  const suppressClick = useRef(false);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    gesture.current = { startX: event.clientX, startY: event.clientY, locked: false, active: true };
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g.active) return;
    const dx = event.clientX - g.startX;
    const dy = event.clientY - g.startY;
    if (!g.locked) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        g.active = false;
        return;
      }
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        g.locked = true;
        setDragging(true);
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic or already-released pointer: the drag still tracks.
        }
      } else {
        return;
      }
    }
    setOffsetX(Math.max(0, dx));
    if (dx > 8) suppressClick.current = true;
  };
  const endGesture = () => {
    const g = gesture.current;
    if (!g.active) return;
    const shouldDismiss = g.locked && offsetX >= SWIPE_THRESHOLD;
    g.active = false;
    g.locked = false;
    setDragging(false);
    setOffsetX(0);
    if (suppressClick.current) {
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 80);
    }
    if (shouldDismiss) onDismiss();
  };

  return (
    <li
      className="relative overflow-hidden border-b border-[var(--border)]"
      onClickCapture={(event) => {
        if (suppressClick.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div
        aria-hidden="true"
        className="absolute inset-0 flex items-center gap-2 bg-[var(--accent)] pl-4 text-[var(--on-accent)]"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3 6h18" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
          <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
        <span className="text-sm font-bold">興味なし</span>
      </div>
      <div
        className="relative touch-pan-y bg-[var(--bg)] py-3"
        style={{
          transform: `translateX(${offsetX}px)`,
          transition: dragging ? "none" : "transform 200ms ease",
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endGesture}
        onPointerCancel={endGesture}
      >
      <div className="flex items-start gap-2">
        <span
          aria-hidden="true"
          className={`mt-2 h-2 w-2 shrink-0 rounded-full ${article.isRead ? "bg-transparent" : "bg-[var(--accent)]"}`}
        />
        <div className="min-w-0 flex-1">
          <p className="text-xs text-[var(--dim)] [overflow-wrap:anywhere]">
            {article.feedName} ・ {timeLabel(article)}
            {failed && <span className="text-[var(--accent)]"> ・ 前回の取得に失敗</span>}
          </p>
          <a
            href={article.link}
            target="_blank"
            rel="noreferrer"
            draggable={false}
            onClick={onOpen}
            className={`mt-0.5 block font-serif text-[14.4px] font-bold leading-snug [overflow-wrap:anywhere] ${
              article.isRead ? "text-[var(--dim)]" : "text-[var(--text)]"
            }`}
          >
            {article.title}
          </a>
          {article.summary && (
            <p className="mt-1 line-clamp-2 text-[11.2px] leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">{article.summary}</p>
          )}
        </div>
      </div>
      <div className="mt-1 flex gap-1 pl-4">
        <button
          type="button"
          onClick={onToggleStar}
          aria-pressed={article.starred}
          aria-label={article.starred ? `「${article.title}」のスターを外す` : `「${article.title}」にスターを付ける`}
          className="rounded-[8px] px-2 py-1 text-base"
        >
          <span className={article.starred ? "text-[var(--accent)]" : "text-[var(--dim)]"}>
            {article.starred ? "★" : "☆"}
          </span>
        </button>
        <button
          type="button"
          onClick={onToggleRead}
          className="rounded-[8px] px-2 py-1 text-sm text-[var(--dim)]"
        >
          {article.isRead ? "未読に戻す" : "既読にする"}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={`「${article.title}」に興味なし（削除）`}
          className="ml-auto flex items-center gap-1 rounded-[8px] px-2 py-1 text-sm text-[var(--dim)]"
        >
          <svg
            aria-hidden="true"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3 6h18" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
            <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
          興味なし
        </button>
      </div>
      </div>
    </li>
  );
}

function AddFeedButton({
  url,
  label,
  onDone,
  onChanged,
}: {
  url: string;
  label: string;
  onDone: (message: string) => void;
  onChanged: () => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: () => api.addFeed({ url }),
    onSuccess: async (result) => {
      // Success is shown only after the stored list reads back with the feed in it.
      await onChanged();
      const data = queryClient.getQueryData<News>(["news"]);
      if (data?.feeds.some((f) => f.id === result.feed.id)) {
        onDone(`「${result.feed.name}」を追加しました（記事 ${result.addedArticles} 件）。`);
      } else {
        onDone("追加を保存できませんでした。もう一度お試しください。");
      }
    },
    onError: (error) => onDone(error instanceof Error ? error.message : "フィードを追加できませんでした。"),
  });
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => add.mutate()}
      disabled={add.isPending}
      className="rounded-[8px] border border-[var(--accent)] px-3 py-1.5 text-sm font-bold text-[var(--accent)] disabled:opacity-50"
    >
      {add.isPending ? "追加中…" : "追加"}
    </button>
  );
}

function FeedManager({
  feeds,
  status,
  notice,
  setNotice,
  onChanged,
}: {
  feeds: Feed[];
  status: News["status"];
  notice: string;
  setNotice: (message: string) => void;
  onChanged: () => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState("");
  const [confirmingId, setConfirmingId] = useState<number | null>(null);

  const add = useMutation({
    mutationFn: (value: string) => api.addFeed({ url: value }),
    onSuccess: async (result) => {
      await onChanged();
      const data = queryClient.getQueryData<News>(["news"]);
      if (data?.feeds.some((f) => f.id === result.feed.id)) {
        setUrl("");
        setNotice(`「${result.feed.name}」を追加しました（記事 ${result.addedArticles} 件）。`);
      } else {
        setNotice("追加を保存できませんでした。もう一度お試しください。");
      }
    },
    onError: (error) =>
      setUrlError(error instanceof Error ? error.message : "フィードを追加できませんでした。URLを確認してください。"),
  });

  const toggle = useMutation({
    mutationFn: (args: { id: number; enabled: boolean }) => api.setFeedEnabled(args),
    onError: () => setNotice("フィードの切り替えに失敗しました。"),
    onSettled: onChanged,
  });

  const remove = useMutation({
    mutationFn: (id: number) => api.removeFeed({ id }),
    onSuccess: () => {
      setConfirmingId(null);
      setNotice("フィードを削除しました。");
    },
    onError: () => setNotice("フィードを削除できませんでした。"),
    onSettled: onChanged,
  });

  return (
    <section id="feeds" aria-label="フィードの管理" className="mt-10 scroll-mt-4">
      <h2 className="font-serif text-[16px] font-bold">フィードの管理</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        毎朝の更新は、色が濃くなっているフィードだけが対象です。薄い色にしても記事は残ります。
      </p>

      <form
        className="mt-4"
        onSubmit={(event) => {
          event.preventDefault();
          const value = url.trim();
          if (!value) {
            setUrlError("フィードのURLを入力してください。");
            return;
          }
          setUrlError("");
          add.mutate(value);
        }}
      >
        <label htmlFor="feed-url" className="text-sm font-medium">
          RSSフィードのURL
        </label>
        <div className="mt-1 flex flex-wrap gap-2">
          <input
            id="feed-url"
            type="url"
            inputMode="url"
            placeholder="https://example.com/feed.xml"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            className="min-w-0 flex-1 basis-56 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base"
          />
          <button
            type="submit"
            disabled={add.isPending}
            className="rounded-[8px] bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
          >
            {add.isPending ? "確認中…" : "フィードを追加"}
          </button>
        </div>
        {add.isPending && (
          <p role="status" className="mt-1 text-sm text-[var(--dim)]">
            フィードを読みに行っています（最大15秒）。
          </p>
        )}
        {urlError && (
          <p role="alert" className="mt-1 text-sm text-[var(--accent)]">
            {urlError}
          </p>
        )}
      </form>

      {notice && (
        <p role="status" className="mt-3 text-sm">
          {notice}
        </p>
      )}

      {feeds.length === 0 ? (
        <p className="mt-4 text-sm text-[var(--dim)]">追加済みのフィードはまだありません。</p>
      ) : (
        <ul className="mt-3 divide-y divide-[var(--border)]">
          {feeds.map((feed) => {
            const item = status.items[`feed-${feed.id}`];
            return (
              <li key={feed.id} className="py-3">
                <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="font-medium leading-snug [overflow-wrap:anywhere]">{feed.name}</p>
                    <p className="mt-0.5 break-all text-xs text-[var(--dim)]">{feed.url}</p>
                    <p className="mt-0.5 text-xs text-[var(--dim)]">
                      記事 {feed.articleCount} 件 ・ 未読 {feed.unreadCount} 件
                    </p>
                    {item?.error && (
                      <p className="mt-0.5 text-xs text-[var(--accent)]">
                        前回の取得に失敗しました（{item.error}）。記事は前回分が残っています。
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={feed.enabled}
                    aria-label={`${feed.name}の毎朝の更新`}
                    onClick={() => toggle.mutate({ id: feed.id, enabled: !feed.enabled })}
                    disabled={toggle.isPending}
                    className={`relative h-8 w-14 shrink-0 rounded-full transition-colors disabled:opacity-50 ${
                      feed.enabled ? "bg-[var(--accent)]" : "bg-[var(--border)]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute top-1 left-1 h-6 w-6 rounded-full bg-white shadow transition-transform ${
                        feed.enabled ? "translate-x-6" : "translate-x-0 opacity-80"
                      }`}
                    />
                  </button>
                </div>
                <div className="mt-1">
                  {confirmingId === feed.id ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm">このフィードと記事を削除しますか？</span>
                      <button
                        type="button"
                        onClick={() => remove.mutate(feed.id)}
                        disabled={remove.isPending}
                        className="rounded-[8px] bg-[var(--accent)] px-3 py-1 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
                      >
                        削除する
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingId(null)}
                        className="rounded-[8px] border border-[var(--border)] px-3 py-1 text-sm"
                      >
                        やめる
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmingId(feed.id)}
                      aria-label={`${feed.name}を削除`}
                      className="rounded-[8px] px-2 py-1 text-sm text-[var(--dim)] underline"
                    >
                      削除
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
