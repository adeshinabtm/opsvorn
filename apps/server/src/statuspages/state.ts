// Component and page states, their Statuspage.io equivalents, and SVG badges.
import { escapeXml } from '../notify/messages';
import type { PublicState } from '../shared/statuspages';
import type { IncidentImpact, MonitorStatus } from '../shared/types';

export const STATE_RANK: Record<PublicState, number> = {
  unknown: 0,
  operational: 1,
  maintenance: 2,
  degraded: 3,
  partial_outage: 4,
  major_outage: 5,
};

export const worst = (a: PublicState, b: PublicState): PublicState => (STATE_RANK[b] > STATE_RANK[a] ? b : a);

export const IMPACT_STATE: Record<IncidentImpact, PublicState> = {
  none: 'operational',
  minor: 'degraded',
  major: 'partial_outage',
  critical: 'major_outage',
};

export const impactState = (impact: string | null | undefined): PublicState => IMPACT_STATE[impact as IncidentImpact] ?? 'degraded';

/** State of a component from its monitors: paused and pending monitors are ignored. */
export function componentState(statuses: MonitorStatus[]): PublicState {
  const live = statuses.filter((s) => s !== 'paused' && s !== 'pending');
  if (!live.length) return 'unknown';
  const down = live.filter((s) => s === 'down').length;
  if (down) return down === live.length ? 'major_outage' : 'partial_outage';
  if (live.some((s) => s === 'degraded')) return 'degraded';
  if (live.every((s) => s === 'maintenance')) return 'maintenance';
  return 'operational';
}

// ------------------------------------------------------------------ Statuspage.io vocabulary

export type Indicator = 'none' | 'minor' | 'major' | 'critical' | 'maintenance';

export const STATE_INDICATOR: Record<PublicState, Indicator> = {
  unknown: 'none',
  operational: 'none',
  maintenance: 'maintenance',
  degraded: 'minor',
  partial_outage: 'major',
  major_outage: 'critical',
};

export const INDICATOR_DESCRIPTION: Record<Indicator, string> = {
  none: 'All Systems Operational',
  minor: 'Minor Service Outage',
  major: 'Partial System Outage',
  critical: 'Major System Outage',
  maintenance: 'Service Under Maintenance',
};

export type CompatComponentStatus = 'operational' | 'degraded_performance' | 'partial_outage' | 'major_outage' | 'under_maintenance';

export const COMPAT_COMPONENT_STATUS: Record<PublicState, CompatComponentStatus> = {
  unknown: 'operational',
  operational: 'operational',
  degraded: 'degraded_performance',
  partial_outage: 'partial_outage',
  major_outage: 'major_outage',
  maintenance: 'under_maintenance',
};

/** Statuspage.io component status or page indicator to our state (third-party components). */
export function stateFromCompat(value: string | null | undefined): PublicState {
  switch (value) {
    case 'operational':
    case 'none':
      return 'operational';
    case 'degraded_performance':
    case 'minor':
      return 'degraded';
    case 'partial_outage':
    case 'major':
      return 'partial_outage';
    case 'major_outage':
    case 'critical':
      return 'major_outage';
    case 'under_maintenance':
    case 'maintenance':
      return 'maintenance';
    default:
      return 'unknown';
  }
}

// ------------------------------------------------------------------ badges

export const STATE_COLOR: Record<PublicState, string> = {
  operational: '#2ea44f',
  degraded: '#dbab09',
  partial_outage: '#e36209',
  major_outage: '#d73a49',
  maintenance: '#0366d6',
  unknown: '#6a737d',
};

export const STATE_LABEL: Record<PublicState, string> = {
  operational: 'operational',
  degraded: 'degraded',
  partial_outage: 'partial outage',
  major_outage: 'major outage',
  maintenance: 'maintenance',
  unknown: 'unknown',
};

export const MONITOR_BADGE_COLORS: Record<string, string> = {
  up: '#2ea44f',
  degraded: '#dbab09',
  down: '#d73a49',
  maintenance: '#0366d6',
  paused: '#6a737d',
  pending: '#6a737d',
};

export function uptimeColor(pct: number): string {
  return pct >= 99.9 ? '#2ea44f' : pct >= 99 ? '#97ca00' : pct >= 95 ? '#dbab09' : '#d73a49';
}

export function formatUptime(pct: number): string {
  return `${pct >= 99.995 ? '100' : pct.toFixed(2)}%`;
}

/** Shields-style flat badge. */
export function badge(label: string, value: string, color: string): string {
  const w = (s: string) => Math.round(s.length * 6.6 + 12);
  const lw = w(label);
  const vw = w(value);
  const total = lw + vw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${escapeXml(label)}: ${escapeXml(value)}">
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="${total}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/><rect width="${total}" height="20" fill="url(#s)"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${lw / 2}" y="14">${escapeXml(label)}</text><text x="${lw + vw / 2}" y="14">${escapeXml(value)}</text></g></svg>`;
}
