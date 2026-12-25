import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyWidget,
  dissolveGroup,
  flattenWidgets,
  groupContent,
  layoutsOverlap,
  moveToGroup,
  powerpackWidgets,
  suggestPowerpackValues,
  variableUsage,
  type Dashboard,
  type Powerpack,
  type PowerpackSummary,
  type Widget,
} from '../src/shared/dashboards';
import { bootDashshare, type DashshareHarness, type Json } from './dashshare-helpers';

let h: DashshareHarness;
beforeAll(async () => {
  h = await bootDashshare();
});
afterAll(async () => {
  await h?.close();
});

const series = (id: string, query: string, layout: Json = {}): Json => ({
  id,
  type: 'timeseries',
  title: `${id} of $service`,
  layout: { x: 0, y: 0, w: 6, h: 4, ...layout },
  options: { queries: [{ name: 'a', source: 'metrics', query }] },
});
const golden = (extra: Json = {}): Json => ({
  name: 'Golden signals',
  description: 'Traffic and latency of one service',
  tags: ['service'],
  variables: [{ name: 'service', tag: 'service', source: 'metrics', default: 'checkout' }],
  widgets: [series('latency', 'avg:http.duration{service:$service}'), series('hits', 'sum:http.hits{service:$service}', { x: 6 })],
  ...extra,
});
const linked = (packId: string, extra: Json = {}, id = 'signals'): Json => ({ id, type: 'group', title: 'Signals', layout: { x: 0, y: 0, w: 12, h: 3 }, options: { packId, ...extra } });
const board = (widgets: Json[], extra: Json = {}): Json => ({ title: 'Service', description: '', tags: [], defaultRange: '1h', variables: [], widgets, ...extra });
const children = (d: Dashboard, i = 0): Widget[] => (d.widgets[i] as Extract<Widget, { type: 'group' }>).options.widgets;
const queryOf = (w: Widget) => (w.options as { queries: Array<{ query: string }> }).queries[0]!.query;

describe('groups', () => {
  it('keep their own widgets, with a height that fits them', async () => {
    const own = { id: 'g', type: 'group', title: 'Hosts', layout: { x: 0, y: 0, w: 12, h: 3 }, options: { color: 'blue', widgets: [series('cpu', 'avg:cpu{*}', { h: 6 }), series('mem', 'avg:mem{*}', { y: 9 })] } };
    const below = series('below', 'avg:disk{*}', { y: 1 });
    const d = await h.ok<Dashboard>('POST', '/dashboards', board([own, below]));
    expect(children(d).map((w) => [w.id, w.layout.y])).toEqual([['cpu', 0], ['mem', 6]]);
    expect(d.widgets[0]!.layout.h).toBe(11);
    expect(d.widgets[1]!.layout.y).toBe(11);
    const { dashboards } = await h.ok<{ dashboards: Array<{ id: string; widgetCount: number }> }>('GET', '/dashboards');
    expect(dashboards.find((x) => x.id === d.id)!.widgetCount).toBe(4);
  });

  it('refuse groups inside groups and repeated ids', async () => {
    const group = (widgets: Json[]) => ({ id: 'g', type: 'group', title: '', layout: { x: 0, y: 0, w: 12, h: 3 }, options: { widgets } });
    expect(await h.errorOf('POST', '/dashboards', board([group([{ ...group([]), id: 'inner' }])]))).toMatch(/group/i);
    expect(await h.errorOf('POST', '/dashboards', board([group([series('cpu', 'avg:cpu{*}')]), series('cpu', 'avg:cpu{*}', { y: 9 })]))).toMatch(/id/i);
  });
});

describe('editing groups', () => {
  const widgets = [
    { id: 'g', type: 'group', title: 'Hosts', layout: { x: 6, y: 0, w: 6, h: 5 }, options: { color: 'none', widgets: [series('cpu', 'avg:cpu{*}'), series('mem', 'avg:mem{*}', { x: 6 })] } },
    series('disk', 'avg:disk{*}'),
    series('below', 'avg:net{*}', { x: 6, y: 5 }),
  ] as unknown as Widget[];
  const layoutOf = (list: Widget[], id: string) => flattenWidgets(list).find((w) => w.id === id)!.layout;

  it('moves widgets in and out, and the group grows and shrinks with them', () => {
    const inside = moveToGroup(widgets, 'disk', 'g');
    expect(inside.map((w) => w.id)).toEqual(['g', 'below']);
    expect(layoutOf(inside, 'disk')).toMatchObject({ x: 0, y: 4 });
    expect(layoutOf(inside, 'g').h).toBe(9);
    expect(layoutOf(inside, 'below').y).toBe(9);
    const outside = moveToGroup(inside, 'disk', null);
    expect(groupContent(outside, 'g').map((w) => w.id)).toEqual(['cpu', 'mem']);
    expect(layoutOf(outside, 'g').h).toBe(5);
    expect(layoutOf(outside, 'disk')).toMatchObject({ x: 0, y: 0 });
    expect(moveToGroup(widgets, 'g', 'g')).toBe(widgets);
  });

  it('leaves its widgets where it was when it is taken apart', () => {
    const flat = dissolveGroup(widgets, 'g');
    expect(flat.map((w) => w.id).sort()).toEqual(['below', 'cpu', 'disk', 'mem']);
    expect(layoutOf(flat, 'cpu')).toMatchObject({ x: 6, y: 0, w: 3 });
    expect(layoutOf(flat, 'mem')).toMatchObject({ x: 9, y: 0, w: 3 });
    for (const a of flat) for (const b of flat) if (a !== b) expect(layoutsOverlap(a.layout, b.layout)).toBe(false);
  });

  it('copies get ids of their own', () => {
    const taken = new Set(flattenWidgets(widgets).map((w) => w.id));
    const copy = copyWidget(widgets[0]!, taken);
    expect(taken.size).toBe(8);
    expect(new Set(flattenWidgets([...widgets, copy]).map((w) => w.id)).size).toBe(8);
  });

  it('suggest the dashboard variable that a powerpack variable stands for', () => {
    const variable = (name: string, tag: string) => ({ name, tag, source: 'metrics' as const, default: `any-${name}` });
    expect(suggestPowerpackValues([variable('env', 'env'), variable('service', 'service'), variable('zone', 'zone')], [variable('app', 'service'), variable('env', 'environment')])).toEqual({
      env: '$env',
      service: '$app',
      zone: 'any-zone',
    });
  });
});

describe('powerpacks', () => {
  it('show one definition on many dashboards, each with its own values', async () => {
    const pack = await h.ok<Powerpack>('POST', '/powerpacks', golden(), h.rita);
    const fixed = await h.ok<Dashboard>('POST', '/dashboards', board([linked(pack.id, { values: { service: 'payments' } })]));
    const follows = await h.ok<Dashboard>(
      'POST',
      '/dashboards',
      board([linked(pack.id, { values: { service: '$app' } })], { title: 'Any app', variables: [{ name: 'app', tag: 'service', source: 'metrics', default: 'search' }] }),
    );
    const plain = await h.ok<Dashboard>('POST', '/dashboards', board([linked(pack.id)], { title: 'Defaults' }));
    expect(children(fixed).map(queryOf)).toEqual(['avg:http.duration{service:payments}', 'sum:http.hits{service:payments}']);
    expect(children(follows).map(queryOf)[0]).toBe('avg:http.duration{service:$app}');
    expect(children(plain).map(queryOf)[0]).toBe('avg:http.duration{service:checkout}');
    expect(children(fixed)[0]!.title).toBe('latency of payments');

    const [row] = (await h.ok<{ powerpacks: PowerpackSummary[] }>('GET', '/powerpacks', undefined, h.viewer)).powerpacks;
    expect(row).toMatchObject({ name: 'Golden signals', widgetTypes: ['timeseries', 'timeseries'], dashboardCount: 3, createdBy: { name: 'Rita' } });

    await h.ok('PUT', `/powerpacks/${pack.id}`, golden({ updatedAt: pack.updatedAt, widgets: [series('errors', 'sum:http.errors{service:$service}', { w: 12, h: 8 })] }));
    const after = await h.ok<Dashboard>('GET', `/dashboards/${fixed.id}`);
    expect(children(after).map(queryOf)).toEqual(['sum:http.errors{service:payments}']);
    expect(after.widgets[0]!.layout.h).toBe(9);
    expect(after.updatedAt).toBe(fixed.updatedAt);
    expect(await h.ok<Json[]>('GET', `/dashboards/${fixed.id}/versions`)).toHaveLength(1);
  });

  it('swap names and fix values in SQL, notes and saved queries', () => {
    const variable = (name: string) => ({ name, tag: name, source: 'metrics' as const, metric: '', default: '*' });
    const layout = { x: 0, y: 0, w: 6, h: 4 };
    const pack = {
      variables: [variable('env'), variable('service'), variable('region')],
      widgets: [
        { id: 'sql', type: 'sql', title: '', layout, options: { sql: 'select {{env}}, {{service}}, {{region}}', params: {} } },
        { id: 'text', type: 'note', title: '$env/$service in $region', layout: { ...layout, y: 4 }, options: { text: 'On $other' } },
      ] as unknown as Widget[],
    };
    const [sql, text] = powerpackWidgets('g', pack, { env: '$service', service: '$env', region: 'eu-west-1' });
    const options = sql!.options as unknown as { sql: string; params: Record<string, string> };
    expect(options.sql).toMatch(/^select \{\{service\}\}, \{\{env\}\}, \{\{(\w+)\}\}$/);
    expect(options.params[/(\w+)\}\}$/.exec(options.sql)![1]!]).toBe('eu-west-1');
    expect(text!.title).toBe('$service/$env in eu-west-1');
    const group = { id: 'g', type: 'group', title: '', layout, options: { color: 'none', packId: 'p', values: { service: '$env' }, widgets: [] } } as unknown as Widget;
    expect([...variableUsage([group])]).toEqual([['env', 1]]);
  });

  it('are shown on shared links, with their data', async () => {
    const pack = await h.ok<Powerpack>('POST', '/powerpacks', golden({ name: 'Shared' }));
    const d = await h.ok<Dashboard>('POST', '/dashboards', board([linked(pack.id, { values: { service: 'payments' } })], { title: 'Wall' }));
    const { token } = await h.ok('POST', `/dashboards/${d.id}/share-links`, { name: 'Wall', mode: 'public' });
    const view = (await h.share(token)).json() as Json;
    const shown = view.dashboard.widgets[0].options.widgets as Json[];
    expect(shown.map((w) => w.title)).toEqual(['latency of payments', 'hits of payments']);
    const to = Date.now();
    const data = await h.share(token, `/widgets/${shown[0]!.id}/query`, { body: { request: { queries: shown[0]!.options.queries, from: to - 3_600_000, to, maxPoints: 60 } } });
    expect(data.statusCode, data.body).toBe(200);
    expect(h.seen.at(-1)).toContain('service:payments');
  });

  it('close up on shared dashboards when some of their widgets are hidden', async () => {
    const note = { id: 'note', type: 'note', title: '', layout: { x: 0, y: 4, w: 12, h: 5 }, options: { text: 'Internal', color: 'none', align: 'left' } };
    const status = { id: 'state', type: 'monitor_summary', title: 'Monitors', layout: { x: 6, y: 0, w: 6, h: 4 }, options: { display: 'both' } };
    const group = { id: 'g', type: 'group', title: 'Hosts', layout: { x: 0, y: 0, w: 12, h: 3 }, options: { color: 'none', widgets: [series('cpu', 'avg:cpu{*}'), status, note] } };
    const d = await h.ok<Dashboard>('POST', '/dashboards', board([group]));
    expect(d.widgets[0]!.layout.h).toBe(10);
    const { token } = await h.ok<{ token: string }>('POST', `/dashboards/${d.id}/share-links`, { name: 'Partners', mode: 'public', options: { hiddenKinds: ['note'] } });
    const [shown] = ((await h.share(token)).json() as { dashboard: Dashboard }).dashboard.widgets;
    expect((shown!.options as Json).widgets.map((w: Widget) => w.id)).toEqual(['cpu', 'state']);
    expect(shown!.layout.h).toBe(5);
    const snapshot = await h.share(token, '/widgets/state/snapshot');
    expect(snapshot.statusCode, snapshot.body).toBe(200);
  });

  it('refuse an outdated edit, groups inside them and changes by viewers', async () => {
    const pack = await h.ok<Powerpack>('POST', '/powerpacks', golden({ name: 'Guarded' }));
    await h.ok('PUT', `/powerpacks/${pack.id}`, golden({ name: 'Guarded', updatedAt: pack.updatedAt }));
    expect(await h.errorOf('PUT', `/powerpacks/${pack.id}`, golden({ updatedAt: pack.updatedAt }), 409)).toMatch(/changed by someone else/);
    expect(await h.errorOf('POST', '/powerpacks', golden({ widgets: [linked(pack.id)] }))).toMatch(/group/i);
    expect(await h.errorOf('POST', '/powerpacks', golden({ widgets: [] }))).toMatch(/widget/i);
    await h.errorOf('POST', '/powerpacks', golden(), 403, h.viewer);
    await h.errorOf('DELETE', `/powerpacks/${pack.id}`, undefined, 403, h.viewer);
  });

  it('leave a copy behind on every dashboard when they are deleted', async () => {
    const pack = await h.ok<Powerpack>('POST', '/powerpacks', golden({ name: 'Short-lived' }));
    const d = await h.ok<Dashboard>('POST', '/dashboards', board([linked(pack.id, { values: { service: 'payments' } })], { title: 'Keeps its widgets' }));
    expect((await h.ok<Powerpack>('GET', `/powerpacks/${pack.id}`)).dashboards).toEqual([{ id: d.id, title: 'Keeps its widgets' }]);
    expect(await h.ok('DELETE', `/powerpacks/${pack.id}`)).toEqual({ ok: true, dashboards: 1 });
    await h.errorOf('GET', `/powerpacks/${pack.id}`, undefined, 404);
    const after = await h.ok<Dashboard>('GET', `/dashboards/${d.id}`);
    expect((after.widgets[0]!.options as Json).packId).toBeUndefined();
    expect(children(after).map(queryOf)).toEqual(['avg:http.duration{service:payments}', 'sum:http.hits{service:payments}']);
  });

  it('can be managed as code together with the dashboards that use them', async () => {
    const doc = (kind: string, name: string, spec: Json) => ({ apiVersion: 'opsvorn.com/v1', kind, metadata: { name }, spec });
    const documents = [
      doc('Dashboard', 'coded', { title: 'Coded', widgets: [{ id: 'signals', type: 'group', title: 'Signals', layout: { x: 0, y: 0, w: 12, h: 3 }, options: { powerpack: 'coded-signals', values: { service: 'payments' } } }] }),
      doc('Powerpack', 'coded-signals', golden({ name: 'Coded signals' })),
    ];
    const { plan } = await h.ok('POST', '/gitops/apply', { documents });
    expect(plan.errors).toEqual([]);
    const list = (await h.ok<{ dashboards: Json[] }>('GET', '/dashboards')).dashboards;
    const d = await h.ok<Dashboard>('GET', `/dashboards/${list.find((x) => x.title === 'Coded')!.id}`);
    expect(children(d).map(queryOf)[0]).toBe('avg:http.duration{service:payments}');
    const again = (await h.ok('POST', '/gitops/plan', { documents })).plan;
    expect(again.summary, JSON.stringify(again.changes)?.slice(0, 1500)).toMatchObject({ create: 0, update: 0, delete: 0 });
  });
});
