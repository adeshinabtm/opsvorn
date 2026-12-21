// SQL widgets run with viewer rights even when the dashboard owner is an administrator.
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { WidgetDataRunner } from '../../dashboards/widget-data';
import { explorerQueries } from '../../db/schema';
import { badRequest, errorMessage, HttpError } from '../../lib/util';
import { explorerErrorBody, NIL_UUID, runSqlQuery } from './execute';

export const SQL_WIDGET_TYPE = 'sql';

export const sqlWidgetOptions = z.object({
  /** Inline SQL, or the id of a shared saved query. */
  sql: z.string().trim().min(1).max(100_000).optional(),
  queryId: z.string().uuid().optional(),
  params: z.record(z.string(), z.string()).optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
}).refine((o) => Boolean(o.sql) !== Boolean(o.queryId), 'Choose either inline SQL or one shared saved query');

export const sqlWidgetRunner: WidgetDataRunner = async (ctx, req) => {
  const parsed = sqlWidgetOptions.safeParse(req.widget.options);
  if (!parsed.success) throw badRequest('SQL widget: options need sql or queryId');
  const o = parsed.data;
  let text = o.sql;
  let defaults: Record<string, string> = {};
  if (o.queryId) {
    const [q] = await ctx.db.select().from(explorerQueries).where(eq(explorerQueries.id, o.queryId));
    if (!q || !q.shared) throw badRequest('SQL widget: the saved query does not exist or is not shared');
    text = q.sql;
    defaults = q.params;
  }
  if (!text?.trim()) throw badRequest('SQL widget: the query is empty');
  try {
    // dashboard variables fill {{params}} of the same name; empty values keep the query's defaults
    const vars = Object.fromEntries(Object.entries(req.values ?? {}).filter(([, v]) => v !== ''));
    return await runSqlQuery(ctx, {
      sql: text,
      params: { ...defaults, ...o.params, ...vars },
      from: req.from,
      to: req.to,
      limit: o.limit ?? 1000,
      role: 'viewer',
      userId: NIL_UUID,
      source: 'widget',
      entityId: o.queryId ?? null,
      audit: false,
      queueMs: 10_000,
    });
  } catch (err) {
    const known = explorerErrorBody(err);
    if (known && known.status < 500) throw new HttpError(known.status, `SQL widget: ${known.body.error}`);
    throw new Error(`SQL widget: ${errorMessage(err)}`);
  }
};
