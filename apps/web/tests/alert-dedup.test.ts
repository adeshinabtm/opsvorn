import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import type { AppComponent } from '@shared/appbuilder';
import type { CellOf, NotebookAlert } from '@shared/notebooks';
import { AlertListView } from '../src/pages/app-builder/runtime/components/opsvorn';
import { AppRuntime } from '../src/pages/app-builder/runtime/store';
import { CellDataView } from '../src/pages/notebooks/cells';

const component: AppComponent = { id: 'alerts', type: 'alert_list', layout: { x: 0, y: 0, w: 6, h: 3 }, props: {} };
const runtime = () => new AppRuntime(
  { version: 1, components: [], queries: [], state: [] },
  {
    appId: 'app', appName: 'App', shownVersion: 1, runContext: {}, navigate: () => {},
    opened: { context: { alert: null, incident: null, service: null, params: {} }, currentUser: { id: 'u', name: 'User', email: 'user@example.test', role: 'viewer', teamIds: [], timezone: 'UTC' } },
  },
);

test('app-builder alert lists include the original event in their merged badge', () => {
  const render = (dedupCount: unknown) => renderToStaticMarkup(createElement(AlertListView, {
    comp: component, props: { data: [{ id: 42, summary: 'Checkout errors', severity: 'warning', status: 'triggered', dedupCount }] },
    rt: runtime(), scope: {}, children: () => null, design: false,
  }));
  assert.doesNotMatch(render(undefined), /Events merged/);
  assert.doesNotMatch(render('invalid'), /Events merged/);
  assert.doesNotMatch(render(0), /Events merged/);
  assert.match(render(1), /title="Events merged into this alert">×2<\/span>/);
  assert.match(render('4'), /title="Events merged into this alert">×5<\/span>/);
});

test('notebook alert summaries count the original and repeated events together', () => {
  const cell: CellOf<'alert'> = { id: 'a', type: 'alert', title: 'Alert', options: { alertId: 42 } };
  const render = (dedupCount: number) => {
    const alert: NotebookAlert = {
      id: 42, summary: 'Checkout errors', severity: 'warning', status: 'triggered', source: 'generic',
      serviceId: 'checkout', serviceName: 'Checkout', monitorId: null, monitorName: null,
      createdAt: '2026-12-01T00:00:00Z', details: '', acknowledgedAt: null, acknowledgedBy: null,
      resolvedAt: null, resolvedBy: null, dedupCount, logs: [],
    };
    return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(CellDataView, {
      cell, data: { kind: 'alert', alert }, from: 0, to: 1000,
      ctx: { time: { preset: '1h' }, variables: [], values: {}, syncId: 'test' }, width: 600, height: 300,
    })));
  };
  assert.doesNotMatch(render(0), /events merged/);
  assert.match(render(1), /2 events merged/);
  assert.match(render(4), /5 events merged/);
});
