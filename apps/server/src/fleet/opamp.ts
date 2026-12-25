// The OpAMP server (HTTP transport): agents poll POST /v1/opamp with AgentToServer messages and get
// ServerToAgent replies carrying their remote configuration and commands.
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { fleetAgents, fleetConfigs } from '../db/schema';
import type { Ctx } from '../engine/context';
import { FLEET_KINDS, FLEET_KIND_LABELS, type FleetComponentHealth, type FleetHealthReport, type FleetKind, type FleetPackageStatus } from '../shared/fleet';
import type { IntakePrincipal } from '../telemetry/intake/keys';
import { autoAssign, versionById, renderFor } from './configs';
import {
  AgentCapabilities,
  AgentToServerFlags,
  CommandType,
  flattenAttributes,
  PACKAGE_STATUS_NAMES,
  RemoteConfigStatuses,
  ServerCapabilities,
  ServerToAgentFlags,
  type AgentConfigMap,
  type AgentToServer,
  type ComponentHealth,
  type ServerToAgent,
} from './opamp-proto';
import { hasCommand, HEARTBEAT_SILENT_MS, isConfigurable, OFFER_RETRY_MS, recordEvents, withCommand, type AgentRow, type EventInput } from './store';
import { EMPTY_HASH, sha256hex } from './template';

export const SERVER_CAPABILITIES =
  ServerCapabilities.AcceptsStatus | ServerCapabilities.OffersRemoteConfig | ServerCapabilities.AcceptsEffectiveConfig | ServerCapabilities.AcceptsPackagesStatus;

export const MAX_UID_BYTES = 64;
const MAX_EFFECTIVE_CONFIG = 512 * 1024;
const MAX_COMPONENTS = 200;

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

/** A message the server refuses (it gets a ServerErrorResponse of type BadRequest). */
export class OpampBadRequest extends Error {}

/** What an agent description says about the agent. */
export interface DescribedAgent {
  kind: FleetKind;
  name: string;
  version: string | null;
  host: string | null;
  os: string | null;
  arch: string | null;
  env: string | null;
  service: string | null;
  attributes: Record<string, string>;
}

export function describeAgent(attrs: Record<string, string>, uidHex: string): DescribedAgent {
  const service = attrs['service.name'] || null;
  const svc = (service ?? '').toLowerCase();
  let kind: FleetKind;
  const declared = attrs['opsvorn.fleet.kind'];
  if (declared && (FLEET_KINDS as readonly string[]).includes(declared)) kind = declared as FleetKind;
  else if (attrs['opsvorn.location.id'] || svc === 'opsvorn-runner') kind = 'runner';
  else if (/otelcol|opentelemetry-collector|otel-collector|collector/.test(svc)) kind = 'collector';
  else if (attrs['telemetry.sdk.language']) kind = 'sdk';
  else kind = 'agent';
  const host = attrs['host.name'] || attrs['k8s.node.name'] || null;
  const name =
    attrs['opsvorn.fleet.name'] ||
    (kind === 'sdk' ? service : null) ||
    attrs['k8s.pod.name'] ||
    host ||
    attrs['service.instance.id'] ||
    service ||
    `${FLEET_KIND_LABELS[kind]} ${uidHex.slice(0, 8)}`;
  return {
    kind,
    name: name.slice(0, 200),
    version: attrs['service.version'] || null,
    host,
    os: attrs['os.type'] || attrs['os.description'] || null,
    arch: attrs['host.arch'] || null,
    env: attrs['deployment.environment.name'] || attrs['deployment.environment'] || null,
    service,
    attributes: attrs,
  };
}

function flattenComponents(map: Record<string, ComponentHealth>, prefix: string, out: Record<string, FleetComponentHealth>, depth: number): void {
  for (const [name, c] of Object.entries(map)) {
    if (Object.keys(out).length >= MAX_COMPONENTS) return;
    const key = prefix ? `${prefix} › ${name}` : name;
    out[key] = { healthy: c.healthy, status: c.status, lastError: c.lastError.slice(0, 1000) };
    if (depth < 4) flattenComponents(c.componentHealthMap, key, out, depth + 1);
  }
}

export function healthReport(h: ComponentHealth): FleetHealthReport {
  const components: Record<string, FleetComponentHealth> = {};
  flattenComponents(h.componentHealthMap, '', components, 1);
  const started = h.startTimeUnixNano > 0n ? Number(h.startTimeUnixNano / 1_000_000n) : null;
  return { status: h.status, lastError: h.lastError.slice(0, 2000), startedAt: started, components };
}

/** The effective configuration as one text: single files as they are, several with a header each. */
export function effectiveConfigText(map: AgentConfigMap): string {
  const names = Object.keys(map).sort();
  if (names.length === 1) return Buffer.from(map[names[0]!]!.body).toString('utf8');
  return names.map((n) => `# --- ${n}\n${Buffer.from(map[n]!.body).toString('utf8')}`).join('\n');
}

const REMOTE_STATUS: Record<number, string> = {
  [RemoteConfigStatuses.UNSET]: 'unset',
  [RemoteConfigStatuses.APPLIED]: 'applied',
  [RemoteConfigStatuses.APPLYING]: 'applying',
  [RemoteConfigStatuses.FAILED]: 'failed',
};

async function findByUid(ctx: Ctx, uidHex: string): Promise<AgentRow | null> {
  const [row] = await ctx.db.select().from(fleetAgents).where(eq(fleetAgents.instanceUid, uidHex)).limit(1);
  return row ?? null;
}

async function findByKey(ctx: Ctx, key: string): Promise<AgentRow | null> {
  const [row] = await ctx.db.select().from(fleetAgents).where(eq(fleetAgents.key, key));
  return row ?? null;
}

/** Processes one AgentToServer message and builds the reply. */
export async function handleAgentMessage(ctx: Ctx, msg: AgentToServer, principal: IntakePrincipal | null, now = new Date()): Promise<ServerToAgent> {
  if (msg.instanceUid.length > MAX_UID_BYTES) throw new OpampBadRequest(`instance_uid is longer than ${MAX_UID_BYTES} bytes`);
  const assignUid = msg.instanceUid.length === 0 || (msg.flags & AgentToServerFlags.RequestInstanceUid) !== 0;
  const newUid = assignUid ? new Uint8Array(randomBytes(16)) : null;
  const oldHex = toHex(msg.instanceUid);
  const uidHex = newUid ? toHex(newUid) : oldHex;
  const reply: ServerToAgent = { instanceUid: msg.instanceUid, flags: 0, capabilities: SERVER_CAPABILITIES };
  if (newUid) reply.agentIdentification = { newInstanceUid: newUid };

  return ctx.mutex.run(`fleet:opamp:${uidHex}`, async () => {
    const events: EventInput[] = [];
    let row = await findByUid(ctx, uidHex);
    if (!row && newUid && oldHex) row = await findByUid(ctx, oldHex);
    const attrs = msg.agentDescription
      ? { ...flattenAttributes(msg.agentDescription.nonIdentifyingAttributes), ...flattenAttributes(msg.agentDescription.identifyingAttributes) }
      : null;
    const described = attrs ? describeAgent(attrs, uidHex) : null;
    let fullState = false;

    if (!row && attrs?.['opsvorn.location.id']) {
      // A runner that also speaks OpAMP joins the inventory entry discovered from its location.
      const runner = await findByKey(ctx, `runner:${attrs['opsvorn.location.id']}`);
      if (runner && !runner.instanceUid) row = runner;
    }
    if (!row) {
      const d = described ?? describeAgent({}, uidHex);
      const [created] = await ctx.db
        .insert(fleetAgents)
        .values({
          key: `opamp:${uidHex}`,
          kind: d.kind,
          source: 'opamp',
          instanceUid: uidHex,
          name: d.name,
          version: d.version,
          host: d.host,
          os: d.os,
          arch: d.arch,
          env: d.env,
          service: d.service,
          attributes: d.attributes,
          capabilities: msg.capabilities,
          connected: true,
          sequenceNum: msg.sequenceNum,
          firstSeenAt: now,
          lastSeenAt: now,
          ingestKeyId: principal?.kind === 'ingest_key' ? principal.keyId : null,
        })
        .onConflictDoNothing({ target: fleetAgents.key })
        .returning();
      row = created ?? (await findByKey(ctx, `opamp:${uidHex}`));
      if (!row) throw new Error('Could not register the agent');
      if (created) events.push({ agentId: row.id, type: 'registered', message: `${FLEET_KIND_LABELS[d.kind]} ${d.name} connected for the first time`, meta: { uid: uidHex } });
      if (!described) fullState = true;
    } else if (msg.sequenceNum !== row.sequenceNum + 1 && !(msg.sequenceNum === 0 && described)) {
      // A gap means the server missed messages (or the agent restarted without saying so).
      fullState = true;
    }

    const patch: Partial<typeof fleetAgents.$inferInsert> = {
      lastSeenAt: now,
      updatedAt: now,
      sequenceNum: msg.sequenceNum,
      capabilities: msg.capabilities,
    };
    if (row.instanceUid !== uidHex) {
      patch.instanceUid = uidHex;
      if (row.key.startsWith('opamp:')) patch.key = `opamp:${uidHex}`;
      if (row.source === 'runner') patch.source = 'opamp';
    }
    if (principal?.kind === 'ingest_key' && principal.keyId && row.ingestKeyId !== principal.keyId) patch.ingestKeyId = principal.keyId;

    if (msg.agentDisconnect) {
      patch.connected = false;
      patch.disconnectedAt = now;
      events.push({ agentId: row.id, type: 'disconnected', message: `${row.name} disconnected` });
    } else if (!row.connected || now.getTime() - row.lastSeenAt.getTime() > HEARTBEAT_SILENT_MS) {
      patch.connected = true;
      patch.disconnectedAt = null;
      events.push({ agentId: row.id, type: 'connected', message: row.instanceUid ? `${row.name} reconnected` : `${row.name} connected over OpAMP` });
    }

    if (described) {
      // A runner keeps the name of its location unless the agent names itself.
      const keepName = row.key.startsWith('runner:') && !attrs?.['opsvorn.fleet.name'];
      Object.assign(patch, {
        kind: described.kind,
        name: keepName ? row.name : described.name,
        version: described.version,
        host: described.host,
        os: described.os,
        arch: described.arch,
        env: described.env,
        service: described.service,
        attributes: described.attributes,
      });
      if (row.version && described.version && row.version !== described.version) {
        events.push({ agentId: row.id, type: 'version_changed', message: `${described.name} upgraded from ${row.version} to ${described.version}`, meta: { from: row.version, to: described.version } });
      }
    }

    if (msg.health) {
      patch.healthy = msg.health.healthy;
      patch.health = healthReport(msg.health);
    }

    // Remote config status before the effective config: an apply resets the drift baseline.
    let justApplied = false;
    if (msg.remoteConfigStatus) {
      const s = msg.remoteConfigStatus;
      const hash = s.lastRemoteConfigHash.length ? toHex(s.lastRemoteConfigHash) : null;
      const status = REMOTE_STATUS[s.status] ?? 'unset';
      const changed = hash !== row.remoteHash || status !== row.remoteStatus;
      patch.remoteHash = hash;
      patch.remoteStatus = status;
      patch.remoteError = s.errorMessage ? s.errorMessage.slice(0, 2000) : null;
      if (changed && hash && hash === row.desiredHash) {
        if (status === 'applied') {
          justApplied = true;
          patch.baselineEffectiveHash = null;
          events.push({ agentId: row.id, type: 'config_applied', message: `${row.name} applied its configuration`, meta: { hash } });
        } else if (status === 'failed') {
          events.push({ agentId: row.id, type: 'config_failed', message: `${row.name} rejected its configuration: ${s.errorMessage || 'no reason given'}`, meta: { hash } });
        }
      }
    }

    if (msg.effectiveConfig) {
      const text = effectiveConfigText(msg.effectiveConfig);
      const hash = sha256hex(text);
      patch.effectiveConfig = text.length > MAX_EFFECTIVE_CONFIG ? `${text.slice(0, MAX_EFFECTIVE_CONFIG)}\n# … truncated` : text;
      patch.effectiveConfigHash = hash;
      const remoteHash = patch.remoteHash !== undefined ? patch.remoteHash : row.remoteHash;
      const remoteStatus = patch.remoteStatus ?? row.remoteStatus;
      const baseline = patch.baselineEffectiveHash !== undefined ? patch.baselineEffectiveHash : row.baselineEffectiveHash;
      if (row.desiredHash && remoteHash === row.desiredHash && remoteStatus === 'applied') {
        if (!baseline) patch.baselineEffectiveHash = hash;
        else if (hash !== baseline && row.effectiveConfigHash === baseline && !justApplied) {
          events.push({ agentId: row.id, type: 'config_drift', message: `${row.name} runs a configuration that differs from the one Opsvorn applied`, meta: { hash } });
        }
      }
    }

    if (msg.packageStatuses) {
      const packages: Record<string, FleetPackageStatus> = {};
      for (const [name, p] of Object.entries(msg.packageStatuses.packages).slice(0, 100)) {
        packages[name] = {
          version: p.agentHasVersion,
          offeredVersion: p.serverOfferedVersion,
          status: PACKAGE_STATUS_NAMES[p.status] ?? String(p.status),
          error: p.errorMessage.slice(0, 1000),
        };
      }
      patch.packages = packages;
    }

    const agent: AgentRow = { ...row, ...(patch as Partial<AgentRow>) };
    if (!agent.desiredHash && isConfigurable(agent) && !msg.agentDisconnect) await autoAssign(ctx, agent, undefined, now);

    // Offer the configuration until the agent reports it (re-offered after a while or a restart), or
    // once more when someone asked to re-send it.
    const caps = Number(agent.capabilities);
    const resend = hasCommand(agent, 'resend') && !msg.agentDisconnect;
    if (resend) patch.pendingCommand = withCommand(agent.pendingCommand, 'resend', false);
    if (agent.desiredHash && (agent.remoteHash !== agent.desiredHash || resend) && isConfigurable(agent) && !msg.agentDisconnect) {
      const recentlyOffered =
        !resend &&
        agent.offeredHash === agent.desiredHash &&
        agent.offeredAt &&
        now.getTime() - agent.offeredAt.getTime() < OFFER_RETRY_MS &&
        msg.sequenceNum !== 0 &&
        !fullState;
      if (!recentlyOffered) {
        const offer = await buildOffer(ctx, agent);
        if (offer) {
          reply.remoteConfig = offer.remoteConfig;
          patch.offeredHash = offer.hash;
          patch.offeredAt = now;
          if (offer.hash !== agent.desiredHash) {
            patch.desiredHash = offer.hash;
            patch.desiredAt = now;
          }
          if (agent.offeredHash !== offer.hash || resend) {
            events.push({ agentId: row.id, type: 'config_sent', message: `${resend ? 'Re-sent' : 'Sent'} ${offer.label} to ${agent.name}`, meta: { hash: offer.hash } });
          }
        }
      }
    }

    if (hasCommand(agent, 'restart') && caps & AgentCapabilities.AcceptsRestartCommand && !msg.agentDisconnect) {
      reply.command = { type: CommandType.Restart };
      patch.pendingCommand = withCommand(patch.pendingCommand !== undefined ? patch.pendingCommand : agent.pendingCommand, 'restart', false);
      events.push({ agentId: row.id, type: 'restart_sent', message: `Restart command sent to ${agent.name}` });
    }

    if (fullState) reply.flags |= ServerToAgentFlags.ReportFullState;
    await ctx.db.update(fleetAgents).set(patch).where(eq(fleetAgents.id, row.id));
    await recordEvents(
      ctx,
      events.map((e) => ({ at: now, ...e })),
    );
    return reply;
  });
}

/** The remote configuration message for an agent's desired state, rendered for it now. */
async function buildOffer(ctx: Ctx, a: AgentRow): Promise<{ remoteConfig: NonNullable<ServerToAgent['remoteConfig']>; hash: string; label: string } | null> {
  if (!a.desiredVersionId) {
    if (a.desiredHash !== EMPTY_HASH) return null;
    return { remoteConfig: { config: {}, configHash: fromHex(EMPTY_HASH) }, hash: EMPTY_HASH, label: 'an empty configuration' };
  }
  const v = await versionById(ctx, a.desiredVersionId);
  if (!v) return null;
  const { text, hash } = renderFor(v, a);
  const [c] = await ctx.db.select({ name: fleetConfigs.name }).from(fleetConfigs).where(eq(fleetConfigs.id, v.configId));
  const name = c?.name ?? 'opsvorn';
  return {
    remoteConfig: { config: { [name]: { body: new Uint8Array(Buffer.from(text, 'utf8')), contentType: 'text/yaml' } }, configHash: fromHex(hash) },
    hash,
    label: `${name} v${v.version}`,
  };
}
