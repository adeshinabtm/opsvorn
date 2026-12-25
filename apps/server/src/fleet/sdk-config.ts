// Remote configuration for SDKs: an instrumented service polls GET /v1/fleet/sdk-config with its ingest
// key and gets the sampling rate, log level and feature toggles Opsvorn assigns to it. Delivering the
// settings counts as applying them; the rollout health wait then checks the service keeps sending.
import { eq } from 'drizzle-orm';
import { fleetAgents, fleetConfigs } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { FleetConfigRef, FleetSdkConfigResponse } from '../shared/fleet';
import type { IntakePrincipal } from '../telemetry/intake/keys';
import { autoAssign, renderFor, versionById } from './configs';
import { sdkKey } from './discovery';
import { AgentCapabilities } from './opamp-proto';
import { recordEvents, type AgentRow, type EventInput } from './store';
import { EMPTY_HASH, sdkSettings } from './template';

/** What polling for settings says about the SDK (query parameters of the request). */
export interface SdkPoll {
  service: string;
  env?: string | null;
  /** The service's own version. */
  version?: string | null;
  /** telemetry.sdk.name, e.g. "opsvorn" or "opentelemetry". */
  sdk?: string | null;
  sdkVersion?: string | null;
  language?: string | null;
  host?: string | null;
}

/** Polling SDKs accept and report remote configuration (in OpAMP capability terms). */
export const SDK_CAPABILITIES = AgentCapabilities.ReportsStatus | AgentCapabilities.AcceptsRemoteConfig | AgentCapabilities.ReportsRemoteConfig;

export const SDK_DEFAULTS = { samplingRate: 1, logLevel: 'info' as const, toggles: {} as Record<string, boolean> };

const clean = (v: string | null | undefined, max: number) => (v && v.trim() ? v.trim().slice(0, max) : null);

export async function pollSdkConfig(ctx: Ctx, poll: SdkPoll, principal: IntakePrincipal | null, now = new Date()): Promise<FleetSdkConfigResponse> {
  const service = poll.service.trim().slice(0, 200);
  const env = (poll.env ?? '').trim().slice(0, 100);
  const key = sdkKey(service, env);
  return ctx.mutex.run(`fleet:sdk:${key}`, async () => {
    const events: EventInput[] = [];
    const attributes: Record<string, string> = {};
    const sdk = clean(poll.sdk, 200);
    const sdkVersion = clean(poll.sdkVersion, 100);
    const language = clean(poll.language, 50);
    const version = clean(poll.version, 100);
    const host = clean(poll.host, 255);
    if (sdk) attributes['telemetry.sdk.name'] = sdk;
    if (sdkVersion) attributes['telemetry.sdk.version'] = sdkVersion;
    if (language) attributes['telemetry.sdk.language'] = language;
    if (version) attributes['service.version'] = version;
    const keyId = principal?.kind === 'ingest_key' ? principal.keyId : null;

    let [row] = await ctx.db.select().from(fleetAgents).where(eq(fleetAgents.key, key));
    if (!row) {
      [row] = await ctx.db
        .insert(fleetAgents)
        .values({
          key,
          kind: 'sdk',
          source: 'telemetry',
          name: service,
          service,
          env: env || null,
          host,
          version: sdkVersion,
          attributes,
          capabilities: SDK_CAPABILITIES,
          connected: true,
          ingestKeyId: keyId,
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .returning();
      events.push({ agentId: row!.id, type: 'registered', message: `${service}${env ? ` (${env})` : ''} asked for its remote configuration for the first time`, at: now });
    } else {
      const patch: Partial<typeof fleetAgents.$inferInsert> = {
        lastSeenAt: now,
        capabilities: Number(row.capabilities) | SDK_CAPABILITIES,
        connected: true,
        updatedAt: now,
      };
      if (host && host !== row.host) patch.host = host;
      if (keyId && keyId !== row.ingestKeyId) patch.ingestKeyId = keyId;
      if (Object.entries(attributes).some(([k, v]) => row!.attributes[k] !== v)) patch.attributes = { ...row.attributes, ...attributes };
      if (sdkVersion && sdkVersion !== row.version) {
        patch.version = sdkVersion;
        if (row.version) {
          events.push({ agentId: row.id, type: 'version_changed', message: `${row.name} moved from SDK ${row.version} to ${sdkVersion}`, meta: { from: row.version, to: sdkVersion }, at: now });
        }
      }
      if (!(Number(row.capabilities) & AgentCapabilities.AcceptsRemoteConfig)) {
        events.push({ agentId: row.id, type: 'registered', message: `${row.name} now polls for its remote configuration`, at: now });
      }
      await ctx.db.update(fleetAgents).set(patch).where(eq(fleetAgents.id, row.id));
      row = { ...row, ...(patch as Partial<AgentRow>) };
    }
    const agent = row!;
    if (!agent.desiredHash) await autoAssign(ctx, agent, undefined, now);

    let settings: Pick<FleetSdkConfigResponse, 'samplingRate' | 'logLevel' | 'toggles'> = { ...SDK_DEFAULTS, toggles: { ...SDK_DEFAULTS.toggles } };
    let config: FleetConfigRef | null = null;
    let etag = 'default';
    let applied: string | null = null;
    if (agent.desiredVersionId) {
      const v = await versionById(ctx, agent.desiredVersionId);
      if (v) {
        const { text, hash } = renderFor(v, agent);
        const parsed = sdkSettings(text);
        settings = { samplingRate: parsed.samplingRate ?? SDK_DEFAULTS.samplingRate, logLevel: parsed.logLevel ?? SDK_DEFAULTS.logLevel, toggles: parsed.toggles };
        const [c] = await ctx.db.select({ name: fleetConfigs.name }).from(fleetConfigs).where(eq(fleetConfigs.id, v.configId));
        config = { id: v.configId, name: c?.name ?? 'sdk', version: v.version };
        etag = hash;
        applied = hash;
        if (hash !== agent.desiredHash) {
          // The template renders differently for this agent now (its attributes changed).
          await ctx.db.update(fleetAgents).set({ desiredHash: hash, desiredAt: now }).where(eq(fleetAgents.id, agent.id));
          agent.desiredHash = hash;
        }
      }
    } else if (agent.desiredHash === EMPTY_HASH) {
      applied = EMPTY_HASH;
    }
    if (applied && (agent.remoteHash !== applied || agent.remoteStatus !== 'applied')) {
      await ctx.db
        .update(fleetAgents)
        .set({ remoteHash: applied, remoteStatus: 'applied', remoteError: null, offeredHash: applied, offeredAt: now })
        .where(eq(fleetAgents.id, agent.id));
      events.push({
        agentId: agent.id,
        type: 'config_applied',
        message: config ? `${agent.name} picked up ${config.name} v${config.version}` : `${agent.name} went back to the default SDK settings`,
        meta: { hash: applied },
        at: now,
      });
    }
    await recordEvents(ctx, events);
    return { service, env, samplingRate: settings.samplingRate, logLevel: settings.logLevel, toggles: settings.toggles, config, etag };
  });
}
