// Upgrade targets: the version each kind of sender should run (per SDK and language, per shipper
// product), how many run something older, and the commands that upgrade them.
import { eq } from 'drizzle-orm';
import { fleetTargets, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import { compareVersions, targetKey, targetKeyLabel, versionLag, type FleetTargetVersion } from '../shared/fleet';
import { loadAgents } from './store';

const KEY_RE = /^(collector|agent|runner|sdk:[^\s]{1,200}|shipper:[^\s]{1,200})$/;

export function validTargetKey(key: string): boolean {
  return KEY_RE.test(key);
}

/** Install or upgrade commands for a target version (shown on the Upgrades page). */
export function upgradeCommands(key: string, version: string | null): Array<{ label: string; command: string }> {
  const v = version ?? '<version>';
  const vv = v.startsWith('v') || v === '<version>' ? v : `v${v}`;
  if (key === 'collector') {
    return [
      { label: 'Docker', command: `docker pull otel/opentelemetry-collector-contrib:${v.replace(/^v/, '')}` },
      { label: 'Helm', command: `helm upgrade otel-collector open-telemetry/opentelemetry-collector --reuse-values --set image.tag=${v.replace(/^v/, '')}` },
    ];
  }
  if (key === 'agent') {
    return [{ label: 'OpAMP supervisor', command: `opampsupervisor --config supervisor.yaml   # point agent.executable at the ${v} build` }];
  }
  if (key === 'runner') {
    const tag = v.replace(/^v/, '');
    return [
      { label: 'Source checkout', command: `git fetch --tags && git checkout ${vv} && pnpm install && VIGIL_URL=… VIGIL_RUNNER_TOKEN=… pnpm runner` },
      {
        label: 'Docker',
        command: `docker build -t vigil:${tag} . && docker run -d -e VIGIL_URL=… -e VIGIL_RUNNER_TOKEN=… vigil:${tag} node --import tsx src/runner/agent.ts`,
      },
    ];
  }
  if (key.startsWith('sdk:')) {
    const [name = '', language = ''] = key.slice(4).split('/');
    const bare = v.replace(/^v/, '');
    if (name === 'vigil' && language === 'nodejs') {
      return [
        { label: 'npm', command: `npm install @vigil/sdk-node@${bare}` },
        { label: 'pnpm', command: `pnpm add @vigil/sdk-node@${bare}` },
      ];
    }
    if (name === 'vigil' && language === 'python') return [{ label: 'pip', command: `pip install --upgrade vigil-sdk==${bare}` }];
    if (name === 'opentelemetry') {
      switch (language) {
        case 'nodejs':
          return [{ label: 'npm', command: `npm install @opentelemetry/sdk-node@${bare}` }];
        case 'python':
          return [{ label: 'pip', command: `pip install --upgrade opentelemetry-sdk==${bare}` }];
        case 'java':
          return [
            {
              label: 'Java agent',
              command: `curl -fsSLO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/download/v${bare}/opentelemetry-javaagent.jar`,
            },
          ];
        case 'go':
          return [{ label: 'Go modules', command: `go get go.opentelemetry.io/otel/sdk@v${bare}` }];
        case 'dotnet':
          return [{ label: 'NuGet', command: `dotnet add package OpenTelemetry --version ${bare}` }];
        case 'ruby':
          return [{ label: 'RubyGems', command: `gem install opentelemetry-sdk -v ${bare}` }];
        case 'php':
          return [{ label: 'Composer', command: `composer require open-telemetry/sdk:${bare}` }];
        case 'rust':
          return [{ label: 'Cargo', command: `cargo add opentelemetry_sdk@${bare}` }];
      }
    }
    return [];
  }
  if (key === 'shipper:vigil-agent') return [{ label: 'Source checkout', command: `git fetch --tags && git checkout ${vv} && pnpm install` }];
  return [];
}

/** Every target key in use (configured or seen on an agent) with the versions running for it. */
export async function listTargets(ctx: Ctx): Promise<FleetTargetVersion[]> {
  const targets = await ctx.db
    .select({ key: fleetTargets.key, version: fleetTargets.version, notes: fleetTargets.notes, updatedAt: fleetTargets.updatedAt, updatedBy: users.name })
    .from(fleetTargets)
    .leftJoin(users, eq(users.id, fleetTargets.updatedBy));
  const byKey = new Map(targets.map((t) => [t.key, t]));
  const running = new Map<string, Map<string, number>>();
  const agents = new Map<string, number>();
  for (const a of await loadAgents(ctx)) {
    const key = targetKey(a);
    agents.set(key, (agents.get(key) ?? 0) + 1);
    if (!a.version) continue;
    let m = running.get(key);
    if (!m) running.set(key, (m = new Map()));
    m.set(a.version, (m.get(a.version) ?? 0) + 1);
  }
  const keys = [...new Set([...byKey.keys(), ...agents.keys()])];
  const order = ['collector', 'agent', 'runner', 'sdk', 'shipper'];
  keys.sort((x, y) => order.indexOf(x.split(':')[0]!) - order.indexOf(y.split(':')[0]!) || x.localeCompare(y));
  return keys.map((key) => {
    const t = byKey.get(key);
    const target = t?.version ?? null;
    const versions = [...(running.get(key) ?? new Map<string, number>()).entries()]
      .map(([version, count]) => ({ version, count, behind: Boolean(versionLag(version, target)?.behind) }))
      .sort((a, b) => compareVersions(b.version, a.version));
    return {
      key,
      label: targetKeyLabel(key),
      version: target,
      notes: t?.notes ?? '',
      updatedAt: t?.updatedAt.toISOString() ?? null,
      running: versions,
      agents: agents.get(key) ?? 0,
      behind: versions.filter((v) => v.behind).reduce((n, v) => n + v.count, 0),
      commands: upgradeCommands(key, target),
    };
  });
}

export async function setTarget(ctx: Ctx, key: string, input: { version: string; notes?: string }, userId: string | null): Promise<void> {
  if (!validTargetKey(key)) throw badRequest(`"${key}" is not an upgrade target (use collector, agent, runner, sdk:<name>/<language> or shipper:<product>)`);
  const version = input.version.trim();
  if (!/^v?\d+(\.\d+){0,3}([-+][\w.-]+)?$/.test(version)) throw badRequest(`"${input.version}" is not a version number`);
  const now = new Date();
  await ctx.db
    .insert(fleetTargets)
    .values({ key, version, notes: input.notes?.trim() ?? '', updatedBy: userId, updatedAt: now })
    .onConflictDoUpdate({ target: fleetTargets.key, set: { version, ...(input.notes !== undefined ? { notes: input.notes.trim() } : {}), updatedBy: userId, updatedAt: now } });
}

export async function deleteTarget(ctx: Ctx, key: string): Promise<void> {
  const res = await ctx.db.delete(fleetTargets).where(eq(fleetTargets.key, key)).returning({ key: fleetTargets.key });
  if (!res.length) throw notFound('Upgrade target');
}
