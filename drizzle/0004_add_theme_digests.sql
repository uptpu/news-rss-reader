CREATE TABLE `theme_digests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`themes` text NOT NULL,
	`article_count` integer DEFAULT 0 NOT NULL,
	`generated_at` integer NOT NULL
);
