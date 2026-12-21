// Integrations catalog (/integrations). The demo's Datadog Agent reports PostgreSQL, Redis, Kafka and
// Kubernetes and its OpenTelemetry SDKs report Node.js, Go and JVM runtimes, so those packs show as Detected
// once the telemetry flows (detection runs 5 seconds after start, then every minute). PostgreSQL and
// Redis are installed up front in the Datadog Agent's naming scheme (the telemetry is not flowing yet,
// so it can't be detected) with their dashboards, recommended monitors and log pipelines. Their
// monitors page nobody: the demo's own monitors do the paging.
import { errorMessage } from '../src/lib/util';
import type { PackInstallResult } from '../src/shared/packs';
import type { DemoSeed } from './demo-kit';

const PACKS = [
  { id: 'postgresql', name: 'PostgreSQL' },
  { id: 'redis', name: 'Redis' },
];

export const seed: DemoSeed = async (kit) => {
  const installed: string[] = [];
  let dashboards = 0;
  let monitors = 0;
  for (const p of PACKS) {
    try {
      const res = await kit.api<PackInstallResult>('POST', `/packs/${p.id}/install`, { scheme: 'datadog' });
      installed.push(p.name);
      dashboards += res.installation.items.filter((i) => i.kind === 'dashboard').length;
      monitors += res.installation.items.filter((i) => i.kind === 'monitor').length;
    } catch (err) {
      kit.log(`Could not install the ${p.name} pack: ${errorMessage(err)}`);
    }
  }
  if (!installed.length) return undefined;
  return {
    lines: [
      `Integrations: ${installed.join(' and ')} packs installed (${dashboards} dashboards, ${monitors} monitors); the other`,
      `              technologies the demo reports (Kafka, Kubernetes, Node.js, Go...) show as Detected`,
    ],
  };
};
