// Standalone server: serves the built client, exposes the actions over
// POST /actions ({ action, args } -> JSON result), stores everything in a
// local SQLite file, and refreshes feeds once every morning.
//
// Environment:
//   PORT          listen port (default 3000)
//   DB_PATH       SQLite file (default ./data/app.db)
//   REFRESH_HOUR  local hour for the automatic morning refresh (default 5)
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readdirSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Actions } from "./actions";
import * as schema from "./schema";
import type { Ctx, Db, RefreshItem } from "./sdk";

const root = join(import.meta.dir, "..", "..");
const dbPath = process.env.DB_PATH ?? join(root, "data", "app.db");
mkdirSync(dirname(dbPath), { recursive: true });
const sqlite = new Database(dbPath, { create: true });
sqlite.exec("PRAGMA journal_mode = WAL;");

// Apply drizzle/*.sql migrations once, in filename order.
sqlite.exec(
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
);
const applied = new Set(
  sqlite.query("SELECT name FROM _migrations").all().map((r: any) => r.name),
);
for (const file of readdirSync(join(root, "drizzle")).sort()) {
  if (!file.endsWith(".sql") || applied.has(file)) continue;
  const sql = readFileSync(join(root, "drizzle", file), "utf8")
    .replaceAll("--> statement-breakpoint", "");
  sqlite.transaction(() => {
    sqlite.exec(sql);
    sqlite
      .query("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)")
      .run(file, Date.now());
  })();
}
sqlite.exec(
  "CREATE TABLE IF NOT EXISTS refresh_status (key TEXT PRIMARY KEY, items TEXT NOT NULL)",
);

const db = drizzle(sqlite, { schema }) as unknown as Db<typeof schema>;
db.batch = async (statements: unknown[]) => {
  for (const statement of statements) await statement;
};

const ctx: Ctx = {
  db: () => db as never,
  invalidateQueries: () => {},
  refreshStore: {
    async read(key) {
      const row = sqlite
        .query("SELECT items FROM refresh_status WHERE key = ?")
        .get(key) as { items: string } | null;
      return row ? (JSON.parse(row.items) as Record<string, RefreshItem>) : {};
    },
    async write(key, items) {
      sqlite
        .query(
          "INSERT INTO refresh_status (key, items) VALUES (?, ?) " +
            "ON CONFLICT(key) DO UPDATE SET items = excluded.items",
        )
        .run(key, JSON.stringify(items));
    },
  },
};

async function runAction(name: string, args: unknown): Promise<unknown> {
  const action = (Actions as Record<string, any>)[name];
  if (!action) throw new Error(`unknown action: ${name}`);
  const parsed = action.request.parse(args ?? {});
  const result = await action.handler(ctx, parsed);
  return action.response.parse(result);
}

const distDir = join(root, "client", "dist");
const port = Number(process.env.PORT ?? 3000);

Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/actions" && req.method === "POST") {
      try {
        const { action, args } = (await req.json()) as {
          action: string;
          args?: unknown;
        };
        return Response.json(await runAction(action, args));
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 400 },
        );
      }
    }
    const filePath = join(distDir, url.pathname === "/" ? "index.html" : url.pathname);
    if (existsSync(filePath) && !filePath.endsWith("/")) {
      return new Response(Bun.file(filePath));
    }
    const index = join(distDir, "index.html");
    if (existsSync(index)) return new Response(Bun.file(index));
    return new Response("client not built: run `bun run build` first", { status: 503 });
  },
});
console.log(`listening on http://localhost:${port} (db: ${dbPath})`);

// Automatic morning refresh (the Muse edition uses a platform schedule).
const refreshHour = Number(process.env.REFRESH_HOUR ?? 5);
let lastRefreshDay = "";
setInterval(() => {
  const now = new Date();
  const day = now.toDateString();
  if (now.getHours() === refreshHour && lastRefreshDay !== day) {
    lastRefreshDay = day;
    runAction("refreshFeeds", {}).catch((e) => console.error("refresh failed", e));
  }
}, 60_000);
