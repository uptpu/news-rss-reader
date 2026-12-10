// Minimal local replacement for the Muse space SDK surface this app
// uses (defineAction / Ctx / refresh helpers). The original app runs as a
// Muse space, where the platform provides the action runtime, the
// database, and per-item refresh bookkeeping. This standalone edition
// keeps the same action code and supplies those pieces directly:
// actions are plain functions, ctx.db() is a Drizzle SQLite database, and
// refresh status is kept in a small table (see server/src/index.ts).
import { z } from "zod";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";

export { z };

export type Db<TSchema extends Record<string, unknown>> =
  BunSQLiteDatabase<TSchema> & {
    // The Muse runtime's database offers batch(); bun-sqlite does not,
    // so the standalone server supplies it (sequential execution).
    batch(statements: unknown[]): Promise<void>;
  };

export interface Ctx {
  db<TSchema extends Record<string, unknown>>(): Db<TSchema>;
  invalidateQueries(): void;
  // Standalone-only: persistence for refresh status items.
  refreshStore: {
    read(key: string): Promise<Record<string, RefreshItem>>;
    write(key: string, items: Record<string, RefreshItem>): Promise<void>;
  };
}

export interface RefreshItem {
  asOf: string | null;
  error: string | null;
}

export const refreshStatusSchema = z.object({
  items: z.record(
    z.string(),
    z.object({ asOf: z.string().nullable(), error: z.string().nullable() }),
  ),
});
export type RefreshStatus = z.infer<typeof refreshStatusSchema>;

export interface ActionDef<ReqSchema extends z.ZodType, ResSchema extends z.ZodType> {
  description: string;
  request: ReqSchema;
  response: ResSchema;
  handler: (ctx: Ctx, args: z.infer<ReqSchema>) => Promise<z.infer<ResSchema>>;
}

export function defineAction<ReqSchema extends z.ZodType, ResSchema extends z.ZodType>(
  def: ActionDef<ReqSchema, ResSchema>,
): ActionDef<ReqSchema, ResSchema> {
  return def;
}

export type ActionsModule = Record<string, ActionDef<z.ZodType, z.ZodType>>;

export async function refreshStatus(ctx: Ctx, key: string): Promise<RefreshStatus> {
  return { items: await ctx.refreshStore.read(key) };
}

// Fetches every item, saving successes and recording failures per item.
// A failed item keeps its previously stored data; the failure is visible
// in the returned status instead of aborting the whole refresh.
export async function refreshEach<TItem, TParsed>(
  ctx: Ctx,
  key: string,
  opts: {
    items: TItem[];
    itemKey: (item: TItem) => string;
    label: string;
    fetch: (item: TItem, signal: AbortSignal) => Promise<TParsed>;
    save: (item: TItem, parsed: TParsed) => Promise<void>;
  },
): Promise<RefreshStatus> {
  const items = await ctx.refreshStore.read(key);
  for (const item of opts.items) {
    const k = opts.itemKey(item);
    try {
      const parsed = await opts.fetch(item, AbortSignal.timeout(20_000));
      await opts.save(item, parsed);
      items[k] = { asOf: new Date().toISOString(), error: null };
    } catch (error) {
      items[k] = {
        asOf: items[k]?.asOf ?? null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  await ctx.refreshStore.write(key, items);
  return { items };
}
