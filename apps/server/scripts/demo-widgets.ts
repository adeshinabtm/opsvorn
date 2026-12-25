// Demo powerpack: the golden signals of one service, shared by two dashboards. The checkout board
// also groups the widgets of its database, so both kinds of group are on show.
import { buildWidgets, type Dashboard, type Powerpack, type WidgetQuery } from '../src/shared/dashboards';
import type { DemoSeed } from './demo-kit';

const spans = (name: string, query: string, measure: WidgetQuery['measure'], hidden?: boolean): WidgetQuery => ({
  name,
  source: 'spans',
  query,
  measure,
  entryOnly: true,
  ...(hidden ? { hidden } : {}),
});
const metric = (query: string): WidgetQuery => ({ name: 'a', source: 'metrics', query });

const goldenSignals = () =>
  buildWidgets([
    { type: 'timeseries', title: 'Requests of $service', layout: [0, 0, 4, 5], options: { queries: [spans('a', 'service:$service', { agg: 'count' })], display: 'bars' } },
    {
      type: 'timeseries',
      title: 'Error rate of $service',
      layout: [4, 0, 4, 5],
      options: {
        queries: [spans('a', 'service:$service', { agg: 'count' }, true), spans('b', 'service:$service status:error', { agg: 'count' }, true)],
        formulas: [{ formula: 'b / a * 100', alias: 'Error rate' }],
        display: 'area',
        unit: 'percent',
        markers: [{ value: 5, label: 'Page at 5%', color: 'red' }],
      },
    },
    { type: 'timeseries', title: 'p95 latency of $service', layout: [8, 0, 4, 5], options: { queries: [spans('a', 'service:$service', { agg: 'p95', field: '@duration' })], unit: 'millisecond' } },
  ]);

const signalsOf = (packId: string, service: string, y: number) => ({
  id: `signals_${service.replaceAll('-', '_')}`,
  type: 'group',
  title: `Golden signals: ${service}`,
  layout: { x: 0, y, w: 12, h: 6 },
  options: { packId, values: { service } },
});

export const seed: DemoSeed = async ({ api }) => {
  const pack = await api<Powerpack>('POST', '/powerpacks', {
    name: 'Golden signals',
    description: 'Requests, error rate and p95 latency of one service. Change it here and every dashboard that has it follows.',
    tags: ['service', 'apm'],
    variables: [{ name: 'service', tag: 'service', source: 'spans', default: 'checkout' }],
    widgets: goldenSignals(),
  });
  const board = (title: string, description: string, widgets: unknown[]) =>
    api<Dashboard>('POST', '/dashboards', { title, description, tags: ['team:shop'], defaultRange: '1h', variables: [], widgets });

  await board('Checkout and its database', 'Is checkout healthy, and if not, is it the database?', [
    signalsOf(pack.id, 'checkout', 0),
    {
      id: 'database',
      type: 'group',
      title: 'PostgreSQL',
      layout: { x: 0, y: 6, w: 12, h: 6 },
      options: {
        color: 'blue',
        widgets: buildWidgets([
          { type: 'timeseries', title: 'Connections in use', layout: [0, 0, 6, 5], options: { queries: [metric('max:postgresql.percent_usage_connections{env:prod} by {host}')], unit: 'fraction' } },
          { type: 'timeseries', title: 'CPU by host', layout: [6, 0, 6, 5], options: { queries: [metric('avg:system.cpu.user{env:prod} by {host}')], unit: 'percent' } },
        ]).map((w, i) => ({ ...w, id: `db_${i}` })),
      },
    },
  ]);
  await board('Order path', 'The two services every order passes, side by side with the same signals.', [
    signalsOf(pack.id, 'checkout', 0),
    signalsOf(pack.id, 'payments', 6),
  ]);
  return { lines: ['Powerpacks:   golden signals, shared by two dashboards (/powerpacks)'] };
};
