// Feature flag and configuration changes from flag tools (LaunchDarkly, Unleash, Flagsmith…).
import { devtoolsFlagChanges } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { recordChangeEvents } from '../intake/changes';
import type { IngestSource } from './integrations';
import type { FlagRecord } from './model';
import { resolveEnv, resolveService } from './resolve';
import { clip } from './util';

export async function resolveFlag(ctx: Ctx, source: IngestSource, f: FlagRecord): Promise<{ service: string | null; env: string | null }> {
  const service = await resolveService(ctx, source, { hints: f.serviceHints });
  const env = f.env ? resolveEnv(source.config, f.env) : null;
  return { service, env };
}

export async function ingestFlag(ctx: Ctx, source: IngestSource, f: FlagRecord): Promise<number> {
  const { service, env } = await resolveFlag(ctx, source, f);
  const [row] = await ctx.db
    .insert(devtoolsFlagChanges)
    .values({
      integrationId: source.integrationId,
      provider: source.provider,
      externalId: f.externalId.slice(0, 300),
      ts: new Date(f.ts),
      kind: f.kind,
      project: f.project,
      flagKey: f.key,
      flagName: f.name,
      env,
      service,
      action: f.action,
      summary: clip(f.summary, 500),
      author: f.author,
      url: f.url,
      enabled: f.enabled,
      tags: f.tags.slice(0, 50),
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return 0;
  const tags: Record<string, string> = { flag: f.key, provider: source.provider };
  if (service) tags.service = service;
  if (env) tags.env = env;
  if (f.project) tags.flag_project = f.project;
  if (f.enabled !== null) tags.enabled = String(f.enabled);
  for (const t of f.tags) {
    const i = t.indexOf(':');
    if (i > 0 && !(t.slice(0, i) in tags)) tags[t.slice(0, i)] = t.slice(i + 1);
  }
  await recordChangeEvents(ctx, [
    {
      timestamp: f.ts,
      kind: f.kind,
      title: clip(f.summary, 300),
      text: `${f.author ?? 'Someone'} ${f.action} ${f.url ? `[${f.name ?? f.key}](${f.url})` : `\`${f.name ?? f.key}\``}${env ? ` in **${env}**` : ''}${f.project ? ` (project ${f.project})` : ''}.`,
      service,
      env,
      version: null,
      tags,
      source: source.provider,
      url: f.url,
      author: f.author,
      alertType: f.enabled === false ? 'warning' : 'info',
      dedupKey: `flag:${f.externalId}`,
      aggregationKey: `flag:${f.project ?? '-'}:${f.key}:${env ?? '-'}`,
    },
  ]);
  return 1;
}
