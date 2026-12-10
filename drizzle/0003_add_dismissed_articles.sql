CREATE TABLE dismissed_articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_id INTEGER NOT NULL,
  feed_url TEXT NOT NULL,
  guid TEXT NOT NULL,
  title TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  published_at INTEGER,
  fetched_at INTEGER NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  dismissed_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX dismissed_feed_guid ON dismissed_articles (feed_id, guid);
--> statement-breakpoint
CREATE INDEX dismissed_feed ON dismissed_articles (feed_id);
--> statement-breakpoint
CREATE INDEX dismissed_category ON dismissed_articles (category);
