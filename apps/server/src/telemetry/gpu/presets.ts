// Scrape presets for GPU sources: the DCGM exporter and the vLLM, TGI and Triton model servers. A
// preset creates an ordinary scrape target (tagged gpu_preset, plus gpu_serving for model servers),
// so collection, retries and status stay in the existing scrape scheduler.
import { asc, eq } from 'drizzle-orm';
import { scrapeTargets } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { GpuPreset, GpuPresetKind, GpuServingEngine } from '../../shared/gpu';
import { SCRAPE_LIMITS } from '../../shared/intake';
import { storeHeaders } from '../intake/secrets';
import { SERVING_TAG } from './serving';

export const PRESET_TAG = 'gpu_preset';

interface PresetDef {
  kind: GpuPresetKind;
  label: string;
  description: string;
  defaultUrl: string;
  intervalSeconds: number;
  serving: GpuServingEngine | null;
}

export const GPU_PRESETS: PresetDef[] = [
  {
    kind: 'dcgm',
    label: 'NVIDIA DCGM exporter',
    description: 'Utilization, SM activity, memory, power, temperature, clocks, XID and ECC errors and profiling counters from dcgm-exporter.',
    defaultUrl: 'http://localhost:9400/metrics',
    intervalSeconds: 15,
    serving: null,
  },
  {
    kind: 'vllm',
    label: 'vLLM',
    description: 'Time to first token, time per output token, end-to-end latency, queue, KV-cache usage and token throughput per model.',
    defaultUrl: 'http://localhost:8000/metrics',
    intervalSeconds: 15,
    serving: 'vllm',
  },
  {
    kind: 'tgi',
    label: 'Text Generation Inference',
    description: 'Request latency, queue size and time, batch size, time per token and generated tokens from Hugging Face TGI.',
    defaultUrl: 'http://localhost:80/metrics',
    intervalSeconds: 15,
    serving: 'tgi',
  },
  {
    kind: 'triton',
    label: 'Triton Inference Server',
    description: 'Request success and failure, queue and compute time, batching and GPU utilization per model from NVIDIA Triton.',
    defaultUrl: 'http://localhost:8002/metrics',
    intervalSeconds: 15,
    serving: 'triton',
  },
];

export const presetDef = (kind: string): PresetDef | undefined => GPU_PRESETS.find((p) => p.kind === kind);

export async function listPresets(ctx: Ctx): Promise<GpuPreset[]> {
  const targets = await ctx.db.select().from(scrapeTargets).orderBy(asc(scrapeTargets.name));
  return GPU_PRESETS.map((p) => ({
    kind: p.kind,
    label: p.label,
    description: p.description,
    defaultUrl: p.defaultUrl,
    intervalSeconds: p.intervalSeconds,
    targets: targets
      .filter((t) => t.tags?.[PRESET_TAG] === p.kind)
      .map((t) => ({ id: t.id, name: t.name, url: t.url, enabled: t.enabled, lastStatus: t.lastStatus, lastScrapeAt: t.lastScrapeAt?.toISOString() ?? null })),
  }));
}

export interface PresetInput {
  kind: GpuPresetKind;
  url?: string;
  name?: string;
  intervalSeconds?: number;
  headers?: Record<string, string>;
  /** Model name for servers without a model label (TGI). */
  model?: string;
  /** Where the server runs, to link it to the GPUs underneath. */
  host?: string;
  pod?: string;
  namespace?: string;
  tags?: Record<string, string>;
  enabled?: boolean;
}

export class PresetError extends Error {}

/** Moves `user:password@` credentials from a URL into an Authorization header (unless one is set). */
function splitCredentials(raw: string, headers: Record<string, string>): { url: string; headers: Record<string, string> } {
  const u = new URL(raw);
  if (!u.username && !u.password) return { url: raw, headers };
  const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  u.username = '';
  u.password = '';
  const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
  return { url: u.toString(), headers: hasAuth ? headers : { ...headers, Authorization: `Basic ${auth}` } };
}

/** Creates the scrape target for a preset. */
export async function applyPreset(ctx: Ctx, input: PresetInput): Promise<typeof scrapeTargets.$inferSelect> {
  const def = presetDef(input.kind);
  if (!def) throw new PresetError(`Unknown preset "${input.kind}"`);
  const raw = (input.url ?? def.defaultUrl).trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PresetError('Enter an http:// or https:// URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new PresetError('Enter an http:// or https:// URL');
  const { url, headers } = splitCredentials(raw, input.headers ?? {});
  const [lo, hi] = SCRAPE_LIMITS.intervalSeconds;
  const intervalSeconds = Math.max(lo, Math.min(hi, Math.round(input.intervalSeconds ?? def.intervalSeconds)));
  const tags: Record<string, string> = { ...(input.tags ?? {}), [PRESET_TAG]: def.kind };
  if (def.serving) tags[SERVING_TAG] = def.serving;
  if (input.model?.trim()) tags.model = input.model.trim();
  if (input.host?.trim()) tags.host = input.host.trim();
  if (input.pod?.trim()) tags.pod = input.pod.trim();
  if (input.namespace?.trim()) tags.namespace = input.namespace.trim();
  const name = (input.name?.trim() || `${def.label} ${new URL(url).host}`).slice(0, 100);
  const [row] = await ctx.db
    .insert(scrapeTargets)
    .values({
      name,
      url,
      enabled: input.enabled ?? true,
      intervalSeconds,
      timeoutMs: Math.max(SCRAPE_LIMITS.timeoutMs[0], Math.min(10_000, intervalSeconds * 1000)),
      tags,
      headers: storeHeaders(ctx.secret, headers),
      metricPrefix: null,
      nextScrapeAt: new Date(),
    })
    .returning();
  return row!;
}

/** Scrape targets created from presets, by kind. */
export async function presetTargets(ctx: Ctx, kind: GpuPresetKind) {
  const rows = await ctx.db.select().from(scrapeTargets).where(eq(scrapeTargets.enabled, true));
  return rows.filter((r) => r.tags?.[PRESET_TAG] === kind);
}
