'use strict';
// Statuspage: a check type and a data source over a vendor's public Atlassian Statuspage API.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const LABELS = {
  operational: 'Operational',
  degraded_performance: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  under_maintenance: 'Under maintenance',
};

async function components(page, ctx) {
  const res = await ctx.http.fetch(`https://${page}.statuspage.io/api/v2/components.json`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${page}.statuspage.io answered HTTP ${res.status}`);
  const body = await res.json();
  const groups = new Map((body.components || []).filter((c) => c.group).map((c) => [c.id, c.name]));
  return {
    latencyMs: res.durationMs,
    pageName: (body.page && body.page.name) || page,
    list: (body.components || []).filter((c) => !c.group).map((c) => ({ ...c, groupName: groups.get(c.group_id) || '' })),
  };
}

function toStatus(status, maintenanceIsDown) {
  if (status === 'operational') return 'up';
  if (status === 'major_outage' || status === 'partial_outage') return 'down';
  if (status === 'under_maintenance') return maintenanceIsDown ? 'down' : 'degraded';
  return 'degraded';
}

const RANK = { up: 0, degraded: 1, down: 2 };

module.exports = definePlugin({
  checks: {
    async component(config, ctx) {
      const { list, pageName, latencyMs } = await components(config.page, ctx);
      const want = (config.component || '').trim().toLowerCase();
      const picked = want ? list.filter((c) => c.name.toLowerCase() === want) : list;
      if (!picked.length) return { status: 'down', message: `${pageName} has no component named "${config.component}"`, latencyMs };
      const worst = picked.reduce((a, c) => (RANK[toStatus(c.status, config.maintenanceIsDown)] > RANK[toStatus(a.status, config.maintenanceIsDown)] ? c : a));
      const status = toStatus(worst.status, config.maintenanceIsDown);
      const affected = picked.filter((c) => c.status !== 'operational');
      return {
        status,
        message: want
          ? `${pageName} · ${worst.name}: ${LABELS[worst.status] || worst.status}`
          : affected.length
            ? `${pageName}: ${affected.length} of ${picked.length} components affected (${affected.slice(0, 3).map((c) => c.name).join(', ')})`
            : `${pageName}: all ${picked.length} components operational`,
        latencyMs,
        metrics: { Components: picked.length, Affected: affected.length },
      };
    },
  },
  datasources: {
    async components(request, ctx) {
      const { list } = await components(request.query.page, ctx);
      const rows = list
        .filter((c) => !request.query.onlyIssues || c.status !== 'operational')
        .map((c) => [c.name, LABELS[c.status] || c.status, c.groupName, Date.parse(c.updated_at) || null]);
      return {
        columns: [
          { name: 'component', type: 'string' },
          { name: 'status', type: 'string' },
          { name: 'group', type: 'string' },
          { name: 'updated', type: 'time' },
        ],
        rows,
      };
    },
  },
});
