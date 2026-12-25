// Entity definition files: Backstage, Datadog v2/v3 and Opsvorn formats, export round trips and the
// three-way merge used by git sync.
import { describe, expect, it } from 'vitest';
import type { CatalogEntity } from '../src/shared/catalog';
import { completeFields, MAX_DEFINITION_BYTES, normField, parseDefinitions, sameField, toBackstage, toDatadogV3 } from '../src/telemetry/catalog/definitions';
import { blankEntity } from '../src/telemetry/catalog/entities';
import { mergeEntity } from '../src/telemetry/catalog/git';

const BACKSTAGE = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: payments
  title: Payments
  description: Charges cards
  tags: [java, pci]
  links:
    - url: https://wiki.acme.io/payments
      title: Payments wiki
    - url: javascript:alert(1)
      title: Bad
  annotations:
    opsvorn.com/oncall-service: Payments On-call
    opsvorn.com/tier: tier1
    opsvorn.com/runbook: https://runbooks.acme.io/payments
    slack.com/channel: "#payments"
    vigil.dev/language: java, kotlin
    github.com/project-slug: acme/payments
spec:
  type: service
  lifecycle: production
  owner: group:default/payments-team
  system: system:shop
  domain: commerce
  dependsOn: [resource:default/payments-db, component:ledger, resource:payment-events]
  providesApis: [payments-api]
  consumesApis: [api:fraud-api]
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata: { name: payments-db }
spec: { type: database, owner: payments-team }
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata: { name: payment-events }
spec: { type: kafka-topic, owner: payments-team }
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata: { name: payments-api }
spec: { type: openapi, lifecycle: production, owner: payments-team, definition: "openapi: 3.0.0" }
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata: { name: payments-team }
spec:
  type: team
  profile: { displayName: Payments Team, email: payments@acme.io }
  parent: engineering
  members: [user:default/ana, bob]
  children: []
---
apiVersion: backstage.io/v1alpha1
kind: Domain
metadata: { name: commerce }
spec: { owner: payments-team }
---
apiVersion: backstage.io/v1alpha1
kind: Widget
metadata: { name: gadget }
`;

const DATADOG_V3 = `apiVersion: v3
kind: service
metadata:
  name: checkout
  displayName: Checkout
  owner: team:checkout-team
  tags: [env:prod]
  links:
    - name: Runbook
      type: runbook
      url: https://runbooks.acme.io/checkout
    - name: Source
      type: repo
      provider: github
      url: https://github.com/acme/checkout
  contacts:
    - type: slack
      contact: https://acme.slack.com/archives/C1
    - type: email
      contact: checkout@acme.io
spec:
  lifecycle: production
  tier: "0"
  type: web
  languages: [typescript]
  dependsOn: [service:payments, datastore:checkout-db]
  componentOf: [system:shop]
extensions:
  opsvorn/oncall-service: Checkout On-call
---
apiVersion: v3
kind: system
metadata: { name: shop, owner: commerce }
spec:
  components: [service:checkout, service:payments]
---
apiVersion: v3
kind: library
metadata: { name: utils }
---
apiVersion: datadoghq.com/v3
kind: frontend
metadata: { name: web-shop }
`;

const byRef = (content: string) => {
  const r = parseDefinitions(content);
  return { ...r, refs: new Map(r.entities.map((e) => [`${e.kind}:${e.name}`, e])) };
};

describe('parsing definitions', () => {
  it('reads Backstage components, resources, APIs and groups', () => {
    const r = byRef(BACKSTAGE);
    expect([...r.refs.keys()]).toEqual(['service:payments', 'datastore:payments-db', 'queue:payment-events', 'api:payments-api', 'team:payments-team']);
    expect(r.warnings).toEqual(['definition (document 6): Backstage Domain entities are not catalog entities in Opsvorn (skipped)']);
    expect(r.errors).toEqual(['definition (document 7): Backstage kind "Widget" is not supported']);

    const payments = r.refs.get('service:payments')!;
    expect(payments).toMatchObject({ format: 'backstage', oncall: 'Payments On-call' });
    expect(payments.warnings).toEqual(['service:payments: link: ignored "javascript:alert(1)" (only http and https URLs are allowed)']);
    expect(payments.fields).toEqual({
      title: 'Payments',
      description: 'Charges cards',
      owner: 'payments-team',
      tier: 'high',
      lifecycle: 'production',
      system: 'shop',
      type: 'service',
      languages: ['java', 'kotlin'],
      runbookUrl: 'https://runbooks.acme.io/payments',
      repoUrl: 'https://github.com/acme/payments',
      docsUrl: 'https://wiki.acme.io/payments',
      chatChannel: '#payments',
      links: [{ name: 'Payments wiki', url: 'https://wiki.acme.io/payments', type: 'doc' }],
      contacts: [{ type: 'slack', contact: '#payments' }],
      tags: ['java', 'pci', 'domain:commerce'],
      relations: [
        { type: 'dependsOn', target: 'datastore:payments-db' },
        { type: 'dependsOn', target: 'service:ledger' },
        // Resource kinds are learned from the other documents in the batch.
        { type: 'dependsOn', target: 'queue:payment-events' },
        { type: 'providesApi', target: 'api:payments-api' },
        { type: 'consumesApi', target: 'api:fraud-api' },
      ],
      spec: {},
    });
    expect(r.refs.get('api:payments-api')!.fields).toMatchObject({ type: 'openapi', owner: 'payments-team', spec: { definition: 'openapi: 3.0.0' } });
    expect(r.refs.get('team:payments-team')!.fields).toMatchObject({
      title: 'Payments Team',
      type: null,
      owner: null,
      contacts: [{ type: 'email', contact: 'payments@acme.io' }],
      spec: { members: ['ana', 'bob'], parent: 'engineering' },
    });
  });

  it('reads Datadog v3 entities', () => {
    const r = byRef(DATADOG_V3);
    expect([...r.refs.keys()]).toEqual(['service:checkout', 'system:shop', 'service:web-shop']);
    expect(r.warnings).toEqual(['definition (document 3): Datadog library entities are not catalog entities in Opsvorn (skipped)']);
    expect(r.errors).toEqual([]);
    expect(r.refs.get('service:checkout')).toMatchObject({
      format: 'datadog-v3',
      oncall: 'Checkout On-call',
      fields: {
        title: 'Checkout',
        owner: 'checkout-team',
        tier: 'critical',
        lifecycle: 'production',
        system: 'shop',
        type: 'web',
        languages: ['typescript'],
        runbookUrl: 'https://runbooks.acme.io/checkout',
        repoUrl: 'https://github.com/acme/checkout',
        docsUrl: null,
        chatChannel: 'https://acme.slack.com/archives/C1',
        tags: ['env:prod'],
        relations: [
          { type: 'dependsOn', target: 'service:payments' },
          { type: 'dependsOn', target: 'datastore:checkout-db' },
        ],
      },
    });
    expect(r.refs.get('system:shop')!.fields).toMatchObject({ owner: 'commerce', spec: { components: ['service:checkout', 'service:payments'] } });
    expect(r.refs.get('service:web-shop')!.fields.type).toBe('browser');
  });

  it('reads Datadog v2 service definitions', () => {
    const r = parseDefinitions(`schema-version: v2.2
dd-service: ledger
team: finance
display-name: Ledger
tier: 2
application: shop
languages: [go]
type: grpc
links:
  - name: Runbook
    type: runbook
    url: https://runbooks.acme.io/ledger
integrations:
  pagerduty:
    service-url: https://acme.pagerduty.com/service-directory/P123
`);
    expect(r.errors).toEqual([]);
    expect(r.entities).toHaveLength(1);
    expect(r.entities[0]).toMatchObject({
      kind: 'service',
      name: 'ledger',
      format: 'datadog-v2',
      warnings: ['service:ledger: ignored integrations'],
      fields: { title: 'Ledger', owner: 'finance', tier: 'medium', system: 'shop', type: 'grpc', languages: ['go'], runbookUrl: 'https://runbooks.acme.io/ledger' },
    });
  });

  it("reads Opsvorn's flat format from JSON", () => {
    const r = parseDefinitions(
      JSON.stringify({
        entities: [
          { kind: 'service', name: 'search', owner: 'team:discovery', tier: 'low', dependsOn: ['catalog-db'], providesApis: ['search-api'], partOf: 'shop', runbook: 'ftp://runbooks' },
          { kind: 'gizmo', name: 'x' },
          { kind: 'service', name: '/etc/passwd' },
          { kind: 'service', name: 'search', owner: 'someone-else' },
        ],
      }),
      { label: 'catalog.json' },
    );
    expect(r.entities).toHaveLength(1);
    expect(r.entities[0]).toMatchObject({
      format: 'opsvorn',
      warnings: ['service:search: runbook: ignored "ftp://runbooks" (only http and https URLs are allowed)'],
      fields: {
        owner: 'discovery',
        tier: 'low',
        runbookUrl: null,
        relations: [
          { type: 'dependsOn', target: 'service:catalog-db' },
          { type: 'providesApi', target: 'api:search-api' },
          { type: 'partOf', target: 'system:shop' },
        ],
      },
    });
    expect(r.errors).toEqual([
      'catalog.json (document 2): kind "gizmo" is not one of service, system, api, datastore, queue, team',
      'catalog.json (document 3): invalid name "/etc/passwd"',
    ]);
    expect(r.warnings).toEqual(['catalog.json: service:search is defined more than once; the first definition wins']);
  });

  it('reports malformed input without throwing', () => {
    expect(parseDefinitions('a: [1, 2', { label: 'bad.yaml' }).errors[0]).toMatch(/^bad\.yaml: /);
    expect(parseDefinitions('hello: world').errors).toEqual(['definition: not a Backstage, Datadog or Opsvorn entity definition']);
    expect(parseDefinitions('- 1\n- 2').errors).toEqual(['definition: expected an object']);
    expect(parseDefinitions('apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata: {}').errors).toEqual(['definition: metadata.name is required']);
    expect(parseDefinitions('x'.repeat(MAX_DEFINITION_BYTES + 1)).errors).toEqual(['definition: larger than 1024 KB']);
    expect(parseDefinitions('  \n').entities).toEqual([]);
    // Alias bombs are cut off.
    const bomb = `a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]\nkind: service\nname: bomb`;
    expect(parseDefinitions(bomb).entities).toEqual([]);
  });
});

describe('exporting definitions', () => {
  const entity: CatalogEntity = {
    ...blankEntity('service', 'Payments API v2'),
    title: 'Payments',
    description: 'Charges cards',
    owner: 'payments-team',
    tier: 'critical',
    lifecycle: 'production',
    system: 'shop',
    type: 'web',
    languages: ['java'],
    runbookUrl: 'https://runbooks.acme.io/payments',
    repoUrl: 'https://github.com/acme/payments',
    docsUrl: 'https://docs.acme.io/payments',
    chatChannel: '#payments',
    tags: ['pci'],
    relations: [
      { type: 'dependsOn', target: 'datastore:payments-db' },
      { type: 'providesApi', target: 'api:payments-api' },
      { type: 'consumesApi', target: 'api:fraud-api' },
    ],
    oncallServiceId: '00000000-0000-4000-8000-000000000001',
    oncallServiceName: 'Payments On-call',
  };
  const core = { title: 'Payments', description: 'Charges cards', owner: 'payments-team', tier: 'critical', lifecycle: 'production', system: 'shop', type: 'web', languages: ['java'] };
  const urls = { runbookUrl: entity.runbookUrl, repoUrl: entity.repoUrl, docsUrl: entity.docsUrl, chatChannel: '#payments' };

  it('round-trips through Backstage YAML', () => {
    const yaml = toBackstage(entity);
    expect(yaml).toContain('name: Payments-API-v2');
    const r = parseDefinitions(yaml);
    expect(r.errors).toEqual([]);
    expect(r.entities[0]).toMatchObject({ kind: 'service', name: 'Payments API v2', format: 'backstage', oncall: 'Payments On-call', fields: { ...core, ...urls, tags: ['pci'], relations: entity.relations } });
  });

  it('round-trips through Datadog v3 YAML', () => {
    const r = parseDefinitions(toDatadogV3(entity));
    expect(r.errors).toEqual([]);
    expect(r.entities[0]).toMatchObject({
      kind: 'service',
      name: 'Payments API v2',
      format: 'datadog-v3',
      oncall: 'Payments On-call',
      // Datadog v3 has no provides/consumes API relations.
      fields: { ...core, ...urls, tags: ['pci'], relations: [{ type: 'dependsOn', target: 'datastore:payments-db' }] },
    });
  });

  it('does not export inferred on-call services', () => {
    const inferred = { ...entity, oncallInferred: true };
    expect(toBackstage(inferred)).not.toContain('oncall-service');
    expect(toDatadogV3(inferred)).not.toContain('oncall-service');
  });

  it('exports teams as Backstage groups', () => {
    const team: CatalogEntity = { ...blankEntity('team', 'payments-team'), title: 'Payments Team', contacts: [{ type: 'email', contact: 'payments@acme.io' }], spec: { members: ['ana'] } };
    const r = parseDefinitions(toBackstage(team));
    expect(r.entities[0]).toMatchObject({ kind: 'team', name: 'payments-team', fields: { title: 'Payments Team', contacts: [{ type: 'email', contact: 'payments@acme.io' }], spec: { members: ['ana'] } } });
  });
});

describe('field comparison', () => {
  it('treats empty values alike and ignores key order', () => {
    for (const v of [null, undefined, '', [], {}]) expect(normField(v)).toBe('null');
    expect(sameField({ b: 1, a: { d: 2, c: 3 } }, { a: { c: 3, d: 2 }, b: 1 })).toBe(true);
    expect(sameField(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameField('x', 'x ')).toBe(false);
  });
});

describe('three-way merge', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const later = new Date('2026-01-02T00:00:00Z');

  it('lets git win on the first sync for the fields it sets', () => {
    const m = mergeEntity(null, completeFields({ owner: 'git-team', tier: 'high' }), { owner: 'local-team', description: 'Local', tier: null }, {}, now);
    expect(m.apply).toEqual({ owner: 'git-team', tier: 'high' });
    expect(m.conflicts).toEqual({});
    expect(m.synced).toMatchObject({ owner: 'git-team', tier: 'high', description: null });
  });

  it('applies remote changes, keeps local edits and records conflicts', () => {
    const base = completeFields({ owner: 'git-team', tier: 'high', lifecycle: 'beta' });
    const remote = completeFields({ owner: 'git-team', tier: 'critical', lifecycle: 'production', description: 'From git', title: 'Same' });
    const local = { owner: 'ui-team', tier: 'high', lifecycle: 'experimental', description: 'Local', title: 'Same' };
    const m = mergeEntity(base, remote, local, {}, now);
    // owner: only local changed (kept). tier: only remote changed (applied). title: both made the same change.
    expect(m.apply).toEqual({ tier: 'critical' });
    expect(m.synced).toMatchObject({ owner: 'git-team', tier: 'critical', title: 'Same', lifecycle: 'beta', description: null });
    expect(m.conflicts).toEqual({
      lifecycle: { local: 'experimental', remote: 'production', at: now.toISOString() },
      description: { local: 'Local', remote: 'From git', at: now.toISOString() },
    });

    // The same conflict keeps its first timestamp; a new remote value restarts it.
    const again = mergeEntity(base, { ...remote, description: 'From git, v2' }, local, m.conflicts, later);
    expect(again.conflicts.lifecycle!.at).toBe(now.toISOString());
    expect(again.conflicts.description).toEqual({ local: 'Local', remote: 'From git, v2', at: later.toISOString() });

    // Git going back to the base value drops the conflict and keeps the local edit.
    const reverted = mergeEntity(base, { ...remote, lifecycle: 'beta', description: null }, local, m.conflicts, later);
    expect(reverted.conflicts).toEqual({});
    expect(reverted.apply).toEqual({ tier: 'critical' });
  });
});
