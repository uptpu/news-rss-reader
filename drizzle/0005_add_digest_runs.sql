CREATE TABLE `digest_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`article_ids` text NOT NULL,
	`partials` text NOT NULL,
	`next_chunk` integer DEFAULT 0 NOT NULL,
	`total_chunks` integer NOT NULL,
	`created_at` integer NOT NULL
);
