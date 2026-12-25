// Consistency of the Kubernetes collector deployment: deploy/kubernetes/opsvorn-k8s.yaml (the Helm
// chart rendered with its default values, kept in sync by deploy/helm/opsvorn-k8s/ci/check.sh), the
// collector configs inside it, the examples, and the install snippets the web app shows.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import {
  datadogAgentValues,
  existingCollectorConfig,
  existingNodeCollectorConfig,
  K8S_NODE_SERVICE,
  operatorInstrumentation,
} from '../../web/src/pages/infrastructure/kubernetes/install';

type Obj = Record<string, any>;

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

function parseDocs(text: string): Obj[] {
  return parseAllDocuments(text).flatMap((doc) => {
    if (doc.errors.length) throw new Error(doc.errors.map((e) => e.message).join('; '));
    const value = doc.toJS();
    return value ? [value as Obj] : [];
  });
}

const manifest = parseDocs(read('deploy/kubernetes/opsvorn-k8s.yaml'));
const ofKind = (kind: string) => manifest.filter((d) => d.kind === kind);
const find = (kind: string, name: string) => manifest.find((d) => d.kind === kind && d.metadata?.name === name);
const workloads = [...ofKind('DaemonSet'), ...ofKind('Deployment')];

/** Collector configs (relay.yaml) by ConfigMap name. */
const relays = new Map<string, string>(
  ofKind('ConfigMap')
    .filter((cm) => typeof cm.data?.['relay.yaml'] === 'string')
    .map((cm) => [cm.metadata.name as string, cm.data['relay.yaml'] as string]),
);

const SIGNALS = new Set(['metrics', 'logs', 'traces']);

/** Everything wrong with a collector config's wiring: undefined, unused or misplaced components. */
function wiringProblems(cfg: Obj): string[] {
  const problems: string[] = [];
  const ids = (section: string) => new Set(Object.keys(cfg[section] ?? {}));
  const receivers = ids('receivers');
  const processors = ids('processors');
  const exporters = ids('exporters');
  const connectors = ids('connectors');
  const extensions = ids('extensions');
  const used = { receivers: new Set<string>(), processors: new Set<string>(), exporters: new Set<string>() };
  const pipelines = Object.entries((cfg.service?.pipelines ?? {}) as Record<string, Obj>);
  if (!pipelines.length) problems.push('no pipelines');
  for (const [id, p] of pipelines) {
    if (!SIGNALS.has(id.split('/')[0])) problems.push(`pipeline ${id}: unknown signal`);
    const list = (key: 'receivers' | 'processors' | 'exporters') => (Array.isArray(p?.[key]) ? (p[key] as string[]) : []);
    if (!list('receivers').length) problems.push(`pipeline ${id}: no receivers`);
    if (!list('exporters').length) problems.push(`pipeline ${id}: no exporters`);
    for (const key of ['receivers', 'processors', 'exporters'] as const) {
      const names = list(key);
      if (new Set(names).size !== names.length) problems.push(`pipeline ${id}: duplicate ${key}`);
      for (const name of names) {
        used[key].add(name);
        const known = key === 'receivers' ? receivers : key === 'processors' ? processors : exporters;
        if (!known.has(name) && !(key !== 'processors' && connectors.has(name))) {
          problems.push(`pipeline ${id}: ${key.slice(0, -1)} ${name} is not defined`);
        }
      }
    }
    // memory_limiter has to see data first to protect the collector
    const procs = list('processors');
    if (procs.includes('memory_limiter') && procs[0] !== 'memory_limiter') {
      problems.push(`pipeline ${id}: memory_limiter is not the first processor`);
    }
  }
  for (const [key, defined] of [['receivers', receivers], ['processors', processors], ['exporters', exporters]] as const) {
    for (const name of defined) if (!used[key].has(name)) problems.push(`${key.slice(0, -1)} ${name} is not used by any pipeline`);
  }
  for (const name of connectors) {
    if (!used.exporters.has(name) || !used.receivers.has(name)) problems.push(`connector ${name} must be an exporter and a receiver`);
  }
  const enabled = new Set<string>(cfg.service?.extensions ?? []);
  for (const name of enabled) if (!extensions.has(name)) problems.push(`extension ${name} is not defined`);
  for (const name of extensions) if (!enabled.has(name)) problems.push(`extension ${name} is not enabled in service.extensions`);
  return problems;
}

/** Names a config reads with ${env:NAME} (and ${env:NAME:-default}). */
function envRefs(text: string): Set<string> {
  return new Set([...text.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)].map((m) => m[1]));
}

const podSpec = (w: Obj): Obj => w.spec.template.spec;
const relayOf = (w: Obj): string | undefined => {
  const volume = (podSpec(w).volumes ?? []).find((v: Obj) => v.configMap && relays.has(v.configMap.name));
  return volume ? relays.get(volume.configMap.name) : undefined;
};

describe('deploy/kubernetes/opsvorn-k8s.yaml', () => {
  it('wiring check reports undefined, misplaced and unused components', () => {
    const broken = {
      receivers: { otlp: {}, unused: {} },
      processors: { batch: {} },
      exporters: { debug: {} },
      extensions: { health_check: {} },
      service: { pipelines: { logs: { receivers: ['otlp'], processors: ['batch', 'memory_limiter'], exporters: ['nope'] } } },
    };
    expect(wiringProblems(broken)).toEqual([
      'pipeline logs: processor memory_limiter is not defined',
      'pipeline logs: exporter nope is not defined',
      'pipeline logs: memory_limiter is not the first processor',
      'receiver unused is not used by any pipeline',
      'exporter debug is not used by any pipeline',
      'extension health_check is not enabled in service.extensions',
    ]);
  });

  it('has both collectors and a collector config for each', () => {
    expect(find('DaemonSet', 'opsvorn-k8s-node')).toBeTruthy();
    expect(find('Deployment', 'opsvorn-k8s-cluster')).toBeTruthy();
    expect([...relays.keys()].sort()).toEqual(['opsvorn-k8s-cluster', 'opsvorn-k8s-node']);
    for (const w of workloads) {
      const relay = relayOf(w);
      expect(relay, `${w.metadata.name} mounts a collector config`).toBeTruthy();
      const args: string[] = podSpec(w).containers[0].args;
      expect(args).toContain('--config=/conf/relay.yaml');
    }
  });

  it.each([...relays.keys()])('collector config %s wires every pipeline to defined components', (name) => {
    const cfg = parse(relays.get(name)!) as Obj;
    expect(wiringProblems(cfg)).toEqual([]);
  });

  it('sends objects and events to /k8s/otlp and everything else to the OTLP endpoint', () => {
    const cluster = parse(relays.get('opsvorn-k8s-cluster')!) as Obj;
    const objects = Object.entries(cluster.service.pipelines as Record<string, Obj>).filter(([, p]) =>
      (p.receivers as string[]).some((r) => r.startsWith('k8sobjects') || r.startsWith('k8s_objects')),
    );
    expect(objects.length).toBe(1);
    for (const [id, p] of objects) {
      expect(id.startsWith('logs')).toBe(true);
      for (const exporter of p.exporters as string[]) {
        expect(cluster.exporters[exporter].endpoint).toMatch(/\/k8s\/otlp$/);
      }
    }
    for (const name of relays.keys()) {
      const cfg = parse(relays.get(name)!) as Obj;
      for (const [id, p] of Object.entries(cfg.service.pipelines as Record<string, Obj>)) {
        if (objects.some(([o]) => o === id && name === 'opsvorn-k8s-cluster')) continue;
        for (const exporter of p.exporters as string[]) {
          const e = cfg.exporters[exporter];
          expect(e.endpoint, `${name} ${id} ${exporter}`).not.toMatch(/\/k8s\/otlp$/);
          // The ingest key comes from the Secret, never from the ConfigMap
          expect(JSON.stringify(e.headers ?? {})).toContain('${env:OPSVORN_INGEST_KEY}');
        }
      }
    }
  });

  it('defines every environment variable a collector config reads', () => {
    for (const w of workloads) {
      const container = podSpec(w).containers[0];
      const env = new Set<string>((container.env ?? []).map((e: Obj) => e.name));
      const missing = [...envRefs(relayOf(w)!)].filter((name) => !env.has(name));
      expect(missing, w.metadata.name).toEqual([]);
    }
  });

  it('takes settings from the documented ConfigMap and the key from the documented Secret', () => {
    const header = read('deploy/kubernetes/opsvorn-k8s.yaml').split('\n---')[0];
    for (const w of workloads) {
      for (const e of podSpec(w).containers[0].env ?? []) {
        const cm = e.valueFrom?.configMapKeyRef;
        const secret = e.valueFrom?.secretKeyRef;
        if (cm) {
          expect(cm.name).toBe('opsvorn-k8s-settings');
          expect(header).toContain(`--from-literal=${cm.key}=`);
        }
        if (secret) expect(secret).toEqual({ name: 'opsvorn-k8s', key: 'ingest-key' });
      }
    }
    expect(header).toContain('create secret generic opsvorn-k8s --from-literal=ingest-key=');
  });

  it('binds each collector to a read-only role through its own service account', () => {
    for (const w of workloads) {
      const account = podSpec(w).serviceAccountName;
      expect(find('ServiceAccount', account)?.metadata.namespace).toBe(w.metadata.namespace);
      const binding = ofKind('ClusterRoleBinding').find((b) =>
        (b.subjects as Obj[]).some((s) => s.kind === 'ServiceAccount' && s.name === account && s.namespace === w.metadata.namespace),
      );
      expect(binding, account).toBeTruthy();
      expect(find(binding!.roleRef.kind, binding!.roleRef.name)).toBeTruthy();
    }
    for (const role of [...ofKind('ClusterRole'), ...ofKind('Role')]) {
      for (const rule of role.rules as Obj[]) {
        expect((rule.verbs as string[]).every((v) => ['get', 'list', 'watch'].includes(v)), role.metadata.name).toBe(true);
        expect(rule.resources).not.toContain('secrets');
        expect(rule.resources).not.toContain('configmaps');
      }
    }
  });

  it('routes the node Service to the node collector ports', () => {
    const service = find('Service', 'opsvorn-k8s-node')!;
    const ds = find('DaemonSet', 'opsvorn-k8s-node')!;
    const labels = ds.spec.template.metadata.labels as Record<string, string>;
    for (const [k, v] of Object.entries(service.spec.selector as Record<string, string>)) expect(labels[k]).toBe(v);
    expect(ds.spec.selector.matchLabels).toEqual(service.spec.selector);
    const ports = new Map<string, number>((podSpec(ds).containers[0].ports as Obj[]).map((p) => [p.name, p.containerPort]));
    for (const p of service.spec.ports as Obj[]) expect(ports.get(p.targetPort), p.name).toBe(p.port);
  });

  it('runs a single cluster collector so objects and cluster metrics are reported once', () => {
    const deployment = find('Deployment', 'opsvorn-k8s-cluster')!;
    expect(deployment.spec.replicas).toBe(1);
    expect(deployment.spec.strategy.type).toBe('Recreate');
  });
});

describe('install snippets', () => {
  const c = { base: 'https://opsvorn.example.com', key: '<OPSVORN_INGEST_KEY>', cluster: 'my-cluster' };

  it.each([
    ['existing cluster collector', existingCollectorConfig(c)],
    ['existing node collector', existingNodeCollectorConfig(c)],
  ])('%s config wires every pipeline to defined components', (_name, text) => {
    expect(wiringProblems(parse(text) as Obj)).toEqual([]);
  });

  it('existing cluster collector sends objects to /k8s/otlp with the key', () => {
    const cfg = parse(existingCollectorConfig(c)) as Obj;
    const objects = cfg.service.pipelines['logs/k8s-objects'];
    expect(cfg.exporters[objects.exporters[0]].endpoint).toBe('https://opsvorn.example.com/k8s/otlp');
    expect(JSON.stringify(cfg.exporters[objects.exporters[0]].headers)).toContain('<OPSVORN_INGEST_KEY>');
  });

  it('match deploy/kubernetes/examples', () => {
    expect(parse(operatorInstrumentation())).toEqual(parse(read('deploy/kubernetes/examples/instrumentation.yaml')));
    expect(parse(datadogAgentValues(c))).toEqual(parse(read('deploy/kubernetes/examples/datadog-values.yaml')));
  });

  it('point applications at the node collector Service the manifest defines', () => {
    const service = find('Service', 'opsvorn-k8s-node')!;
    const host = `${service.metadata.name}.${service.metadata.namespace}.svc.cluster.local`;
    expect(K8S_NODE_SERVICE).toBe(host);
    const port = (name: string) => (service.spec.ports as Obj[]).find((p) => p.name === name)!.port;
    const http = `http://${host}:${port('otlp-http')}`;
    const instrumentation = parse(read('deploy/kubernetes/examples/instrumentation.yaml')) as Obj;
    expect(instrumentation.spec.exporter.endpoint).toBe(http);
    expect(instrumentation.spec.nodejs.env).toContainEqual({ name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: `http://${host}:${port('otlp-grpc')}` });
    const app = parseDocs(read('deploy/kubernetes/examples/example-app.yaml')).find((d) => d.kind === 'Deployment')!;
    expect(podSpec(app).containers[0].env).toContainEqual({ name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: http });
  });
});
