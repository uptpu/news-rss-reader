ALTER TABLE digest_runs ADD COLUMN updated_at integer;
--> statement-breakpoint
UPDATE digest_runs SET updated_at = created_at WHERE updated_at IS NULL;
