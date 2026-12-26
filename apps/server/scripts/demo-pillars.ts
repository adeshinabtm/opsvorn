// Runs the demo data of every pillar. Each team owns its scripts/demo-<team>.ts; a failing seed is
// reported and skipped so that the rest of the demo still starts.
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import type { SimTrace } from './demo-shop';
import { seed as ai } from './demo-ai';
import { seed as aiops } from './demo-aiops';
import { seed as analytics } from './demo-analytics';
import { seed as apicatalog } from './demo-apicatalog';
import { seed as appbuilder } from './demo-appbuilder';
import { seed as appsec } from './demo-appsec';
import { seed as aws } from './demo-aws';
import { seed as cases } from './demo-cases';
import { seed as catalog } from './demo-catalog';
import { seed as certs } from './demo-certs';
import { seed as chaos } from './demo-chaos';
import { seed as checks } from './demo-checks';
import { seed as cloudmap } from './demo-cloudmap';
import { seed as codesec } from './demo-codesec';
import { seed as cost } from './demo-cost';
import { seed as cspm } from './demo-cspm';
import { seed as dashshare } from './demo-dashshare';
import { seed as dataobs } from './demo-dataobs';
import { seed as dbm } from './demo-dbm';
import { seed as liveDebugger } from './demo-debugger';
import { seed as delivery } from './demo-delivery';
import { seed as dsm } from './demo-dsm';
import { seed as e2e } from './demo-e2e';
import { seed as errors } from './demo-errors';
import { seed as flags } from './demo-flags';
import { seed as fleet } from './demo-fleet';
import { seed as genmetrics } from './demo-genmetrics';
import { seed as gitops } from './demo-gitops';
import { seed as gpu } from './demo-gpu';
import { seed as kubernetes } from './demo-kubernetes';
import { seed as loadtest } from './demo-loadtest';
import { seed as metering } from './demo-metering';
import { seed as mobile } from './demo-mobile';
import { seed as mobiletest } from './demo-mobiletest';
import { seed as network } from './demo-network';
import { seed as notebooks } from './demo-notebooks';
import { seed as notify } from './demo-notify';
import { seed as oncall } from './demo-oncall';
import { seed as packs } from './demo-packs';
import { seed as paging } from './demo-paging';
import { seed as pipelines } from './demo-pipelines';
import { seed as platform } from './demo-platform';
import { seed as plugins } from './demo-plugins';
import { seed as promql } from './demo-promql';
import { seed as serverless } from './demo-serverless';
import { seed as ddcompat } from './demo-ddcompat';
import { seed as selfhost } from './demo-selfhost';
import { seed as chatops } from './demo-chatops';
import { seed as ssi } from './demo-ssi';
import { seed as quality } from './demo-quality';
import { seed as replay } from './demo-replay';
import { seed as rightsizing } from './demo-rightsizing';
import { seed as rpa } from './demo-rpa';
import { seed as siem } from './demo-siem';
import { seed as slo } from './demo-slo';
import { seed as sql } from './demo-sql';
import { seed as statuspage } from './demo-statuspage';
import { seed as triage } from './demo-triage';
import { seed as ux } from './demo-ux';
import { seed as widgets } from './demo-widgets';
import { seed as workflows } from './demo-workflows';
import { seed as workload } from './demo-workload';
import { seed as autofix } from './demo-autofix';

// Order matters only where a seed uses another pillar's data (the catalog and notebooks go last).
const SEEDS: Array<[string, DemoSeed]> = [
  ['platform', platform],
  ['paging', paging],
  ['oncall', oncall],
  ['checks', checks],
  ['certs', certs],
  ['e2e', e2e],
  ['loadtest', loadtest],
  ['rpa', rpa],
  ['workflows', workflows],
  ['replay', replay],
  ['dbm', dbm],
  ['network', network],
  ['cost', cost],
  ['aws', aws],
  ['pipelines', pipelines],
  ['siem', siem],
  ['appsec', appsec],
  ['flags', flags],
  ['statuspage', statuspage],
  ['analytics', analytics],
  ['mobile', mobile],
  ['dsm', dsm],
  ['dataobs', dataobs],
  ['cspm', cspm],
  ['debugger', liveDebugger],
  ['chaos', chaos],
  ['gitops', gitops],
  ['errors', errors],
  ['delivery', delivery],
  ['slo', slo],
  ['fleet', fleet],
  ['metering', metering],
  ['workload', workload],
  ['codesec', codesec],
  // Checks tests, scans, synthetic runs and deployments, so it comes after them.
  ['quality', quality],
  ['sql', sql],
  ['rightsizing', rightsizing],
  ['cloudmap', cloudmap],
  ['mobiletest', mobiletest],
  ['appbuilder', appbuilder],
  ['apicatalog', apicatalog],
  ['aiops', aiops],
  ['plugins', plugins],
  ['gpu', gpu],
  ['kubernetes', kubernetes],
  ['notify', notify],
  ['dashshare', dashshare],
  ['widgets', widgets],
  ['genmetrics', genmetrics],
  ['promql', promql],
  ['serverless', serverless],
  ['ddcompat', ddcompat],
  ['selfhost', selfhost],
  ['chatops', chatops],
  ['ssi', ssi],
  ['packs', packs],
  ['cases', cases],
  ['catalog', catalog],
  ['notebooks', notebooks],
  ['ux', ux],
  ['ai', ai],
  ['autofix', autofix],
  ['triage', triage],
];

export interface SeededPillars {
  lines: string[];
  start(): void;
  stop(): Promise<void>;
  /** Lets every pillar tag a simulated shop trace (DemoPillar.decorateTrace). */
  decorateTrace(trace: SimTrace): void;
}

export async function seedPillars(kit: DemoKit): Promise<SeededPillars> {
  const done: Array<[string, DemoPillar]> = [];
  for (const [name, seed] of SEEDS) {
    try {
      const pillar = await seed(kit);
      if (pillar) done.push([name, pillar]);
    } catch (err) {
      kit.log(`Demo data for ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const decorators = done.filter(([, p]) => p.decorateTrace);
  const broken = new Set<string>();
  return {
    lines: done.flatMap(([, p]) => p.lines ?? []),
    start() {
      for (const [name, p] of done) {
        try {
          p.start?.();
        } catch (err) {
          kit.log(`Demo feed for ${name} failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
    async stop() {
      await Promise.all(done.map(([, p]) => Promise.resolve(p.stop?.()).catch(() => undefined)));
    },
    decorateTrace(trace) {
      for (const [name, p] of decorators) {
        if (broken.has(name)) continue;
        try {
          p.decorateTrace!(trace);
        } catch (err) {
          broken.add(name);
          kit.log(`Demo traces could not be tagged by ${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}
