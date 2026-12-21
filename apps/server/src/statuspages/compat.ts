// Statuspage.io-compatible API (/api/v2/*.json): the same shapes Atlassian Statuspage serves, so existing
// clients, aggregators and widgets work unchanged.
import { createHash } from 'node:crypto';
import type { PublicIncidentView, PublicMaintenanceView, PublicState } from '../shared/statuspages';
import type { PublicCore } from './public';
import type { PageRow } from './pages';
import { COMPAT_COMPONENT_STATUS, impactState, INDICATOR_DESCRIPTION, STATE_INDICATOR, worst } from './state';

type Core = Pick<PublicCore, 'url' | 'generatedAt' | 'overall' | 'components'>;

export function compatPage(page: Pick<PageRow, 'id' | 'title' | 'updatedAt'>, core: Core) {
  return {
    id: page.id,
    name: page.title,
    url: core.url,
    time_zone: 'Etc/UTC',
    updated_at: core.generatedAt,
  };
}

export function compatStatus(core: Pick<PublicCore, 'overall'>) {
  const indicator = STATE_INDICATOR[core.overall];
  return { indicator, description: INDICATOR_DESCRIPTION[indicator] };
}

export const groupId = (pageId: string, group: string) => `g_${createHash('sha256').update(`${pageId}:${group}`).digest('hex').slice(0, 12)}`;

export interface CompatComponent {
  id: string;
  name: string;
  status: string;
  created_at: string;
  updated_at: string;
  position: number;
  description: string | null;
  showcase: boolean;
  start_date: string | null;
  group_id: string | null;
  page_id: string;
  group: boolean;
  only_show_if_degraded: boolean;
  components?: string[];
}

/** Components in page order; named groups become group components listing their children. */
export function compatComponents(page: Pick<PageRow, 'id' | 'createdAt'>, core: Core): CompatComponent[] {
  const created = page.createdAt.toISOString();
  const out: CompatComponent[] = [];
  const groups = new Map<string, { row: CompatComponent; state: PublicState }>();
  let position = 0;
  for (const c of core.components) {
    let gid: string | null = null;
    if (c.group) {
      gid = groupId(page.id, c.group);
      let g = groups.get(gid);
      if (!g) {
        g = {
          row: {
            id: gid,
            name: c.group,
            status: 'operational',
            created_at: created,
            updated_at: core.generatedAt,
            position: ++position,
            description: null,
            showcase: false,
            start_date: null,
            group_id: null,
            page_id: page.id,
            group: true,
            only_show_if_degraded: false,
            components: [],
          },
          state: 'unknown',
        };
        groups.set(gid, g);
        out.push(g.row);
      }
      g.row.components!.push(c.id);
      g.state = worst(g.state, c.status);
      g.row.status = COMPAT_COMPONENT_STATUS[g.state];
    }
    out.push({
      id: c.id,
      name: c.name,
      status: COMPAT_COMPONENT_STATUS[c.status],
      created_at: created,
      updated_at: core.generatedAt,
      position: ++position,
      description: c.description || null,
      showcase: true,
      start_date: null,
      group_id: gid,
      page_id: page.id,
      group: false,
      only_show_if_degraded: false,
    });
  }
  return out;
}

function affected(core: Core, ids: string[], state: PublicState) {
  const comps = core.components.filter((c) => ids.includes(c.id));
  return comps.map((c) => ({ code: c.id, name: c.name, old_status: 'operational', new_status: COMPAT_COMPONENT_STATUS[state] }));
}

export function compatIncident(page: Pick<PageRow, 'id' | 'createdAt'>, core: Core, inc: PublicIncidentView) {
  const all = compatComponents(page, core);
  const state = inc.resolvedAt ? 'operational' : impactState(inc.impact);
  const monitoring = [...inc.updates].reverse().find((u) => u.status === 'monitoring');
  return {
    id: inc.id,
    name: inc.title,
    status: inc.status,
    created_at: inc.createdAt,
    updated_at: inc.updatedAt,
    monitoring_at: monitoring?.createdAt ?? null,
    resolved_at: inc.resolvedAt,
    impact: inc.impact,
    shortlink: `${core.url}?incident=${inc.id}`,
    started_at: inc.createdAt,
    page_id: page.id,
    incident_updates: inc.updates.map((u) => ({
      id: u.id,
      status: u.status,
      body: u.message,
      incident_id: inc.id,
      created_at: u.createdAt,
      updated_at: u.createdAt,
      display_at: u.createdAt,
      affected_components: affected(core, inc.componentIds, u.status === 'resolved' ? 'operational' : state),
      deliver_notifications: true,
      custom_tweet: null,
      tweet_id: null,
    })),
    components: all.filter((c) => !c.group && inc.componentIds.includes(c.id)),
  };
}

const MAINTENANCE_STATUS = { scheduled: 'scheduled', in_progress: 'in_progress', completed: 'completed' } as const;

export function compatMaintenance(page: Pick<PageRow, 'id' | 'createdAt'>, core: Core, m: PublicMaintenanceView) {
  const all = compatComponents(page, core);
  const at = m.startsAt ?? core.generatedAt;
  const updateId = createHash('sha256').update(`${m.id}:${at}:${m.status}`).digest('hex').slice(0, 24);
  return {
    id: m.id,
    name: m.title,
    status: MAINTENANCE_STATUS[m.status],
    created_at: at,
    updated_at: at,
    monitoring_at: null,
    resolved_at: m.status === 'completed' ? (m.endsAt ?? at) : null,
    impact: 'maintenance',
    shortlink: core.url,
    started_at: at,
    page_id: page.id,
    scheduled_for: m.startsAt,
    scheduled_until: m.endsAt,
    incident_updates: [
      {
        id: updateId,
        status: MAINTENANCE_STATUS[m.status],
        body: m.description || m.title,
        incident_id: m.id,
        created_at: at,
        updated_at: at,
        display_at: at,
        affected_components: affected(core, m.componentIds, m.status === 'in_progress' ? 'maintenance' : 'operational'),
        deliver_notifications: true,
        custom_tweet: null,
        tweet_id: null,
      },
    ],
    components: all.filter((c) => !c.group && m.componentIds.includes(c.id)),
  };
}

export type CompatResource =
  | 'summary'
  | 'status'
  | 'components'
  | 'incidents'
  | 'incidents/unresolved'
  | 'scheduled-maintenances'
  | 'scheduled-maintenances/upcoming'
  | 'scheduled-maintenances/active';

export const COMPAT_RESOURCES: CompatResource[] = [
  'summary',
  'status',
  'components',
  'incidents',
  'incidents/unresolved',
  'scheduled-maintenances',
  'scheduled-maintenances/upcoming',
  'scheduled-maintenances/active',
];

/** Builds one /api/v2 resource. `latest` holds the 50 most recent incidents (only needed for `incidents`). */
export function compatResource(page: PageRow, core: PublicCore, resource: CompatResource, latest: PublicIncidentView[] = []) {
  const p = compatPage(page, core);
  const inc = (list: PublicIncidentView[]) => list.map((i) => compatIncident(page, core, i));
  const maint = (list: PublicMaintenanceView[]) => list.map((m) => compatMaintenance(page, core, m));
  switch (resource) {
    case 'summary':
      return {
        page: p,
        components: compatComponents(page, core),
        incidents: inc(core.activeIncidents),
        scheduled_maintenances: maint(core.maintenance),
        status: compatStatus(core),
      };
    case 'status':
      return { page: p, status: compatStatus(core) };
    case 'components':
      return { page: p, components: compatComponents(page, core) };
    case 'incidents':
      return { page: p, incidents: inc(latest) };
    case 'incidents/unresolved':
      return { page: p, incidents: inc(core.activeIncidents) };
    case 'scheduled-maintenances':
      return { page: p, scheduled_maintenances: maint([...core.maintenance, ...core.completedMaintenance]) };
    case 'scheduled-maintenances/upcoming':
      return { page: p, scheduled_maintenances: maint(core.maintenance.filter((m) => m.status === 'scheduled')) };
    case 'scheduled-maintenances/active':
      return { page: p, scheduled_maintenances: maint(core.maintenance.filter((m) => m.status === 'in_progress')) };
  }
}
