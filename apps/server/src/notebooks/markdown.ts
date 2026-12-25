// Markdown export: the notebook as a portable document. Text cells stay as written; data cells become
// tables, numbers and charts (SVG images inlined as data URIs), so the file reads in any Markdown viewer.
import { applyTitleVariables } from '../shared/dashboards';
import { CHANGE_EVENT_KIND_LABELS } from '../shared/insights';
import { budgetLeft } from '../shared/slo';
import { CELL_HEIGHT_PX, type Cell, type CellRenderResponse } from '../shared/notebooks';
import {
  cellResult,
  cellTitle,
  formatDuration,
  formatRange,
  formatWhen,
  LIGHT_THEME,
  logColumn,
  pageValues,
  queryValueOf,
  svgChart,
  tableOf,
  timeseriesSeries,
  toplistOf,
  type PageNotebook,
} from './html';

export interface MarkdownOptions {
  zone: string;
  now: number;
  /** Origin same-site links resolve against. */
  baseUrl: string;
  values?: Record<string, string>;
}

/** Text for a Markdown table cell: one line, pipes escaped, no raw HTML. */
export function mdCell(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
    .replace(/</g, '&lt;')
    .trim();
}

function mdTable(head: string[], rows: string[][], numeric: boolean[] = []): string {
  const line = (cells: string[]) => `| ${cells.map((c) => mdCell(c) || ' ').join(' | ')} |`;
  return [line(head), `| ${head.map((_, i) => (numeric[i] ? '---:' : '---')).join(' | ')} |`, ...rows.map(line)].join('\n');
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const quote = (s: string) => `> _${s.replace(/[_*`]/g, (c) => `\\${c}`)}_`;

function cellMarkdown(cell: Cell, res: CellRenderResponse | undefined, o: MarkdownOptions, title: string): string {
  if (cell.type === 'image') {
    const src = cell.options.src.startsWith('/') ? `${o.baseUrl.replace(/\/$/, '')}${cell.options.src}` : cell.options.src;
    if (!src) return '';
    return `![${mdCell(cell.options.alt)}](${src})${cell.options.caption.trim() ? `\n\n_${mdCell(cell.options.caption)}_` : ''}`;
  }
  const data = res?.data;
  if (!data || data.kind === 'none') return quote('Not loaded');
  switch (data.kind) {
    case 'pending':
    case 'unavailable':
    case 'missing':
    case 'error':
      return quote(data.message);
    case 'query': {
      const r = data.response;
      if (cell.type === 'timeseries') {
        const o2 = cell.options;
        const svg = svgChart({
          id: `c-${cell.id}`,
          series: timeseriesSeries(cell, r, LIGHT_THEME),
          from: res!.from,
          to: res!.to,
          display: o2.display,
          stacked: o2.stacked,
          unit: o2.unit?.trim() || r.series.find((s) => s.unit)?.unit || null,
          yMin: o2.yMin,
          yMax: o2.yMax,
          thresholds: o2.markers.map((m) => ({ value: m.value, label: m.label, color: LIGHT_THEME.colors[m.color] })),
          marks: cell.marks,
          width: 800,
          height: CELL_HEIGHT_PX[cell.size ?? 'm'],
          zone: o.zone,
          theme: LIGHT_THEME,
          legend: true,
          title,
        });
        return `![${mdCell(title || 'Chart')}](data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')})`;
      }
      if (cell.type === 'query_value') {
        const v = queryValueOf(cell, r);
        if (v.error) return quote(v.error);
        return v.value === null ? quote('No data in this time range') : `**${mdCell(v.text)}** (${cell.options.reducer === 'overall' ? 'overall value' : cell.options.reducer} over the time range)`;
      }
      if (cell.type === 'toplist') {
        const t = toplistOf(cell, r);
        if (t.error) return quote(t.error);
        if (!t.rows.length) return quote('No data in this time range');
        return mdTable(
          ['#', 'Group', 'Value'],
          t.rows.map((row, i) => [String(i + 1), row.label, row.text]),
          [true, false, true],
        );
      }
      if (cell.type === 'table') {
        const t = tableOf(cell, r);
        if (t.error) return quote(t.error);
        if (!t.rows.length) return quote('No data in this time range');
        return mdTable(
          t.head.map((h) => h.label),
          t.rows.map((row) => row.map((v) => v ?? '—')),
          t.head.map((h) => h.numeric),
        );
      }
      return '';
    }
    case 'logs': {
      if (!data.logs.length) return quote('No logs in this time range');
      const cols = cell.type === 'log_stream' ? cell.options.columns : [];
      return mdTable(
        ['Time', 'Status', ...cols, 'Message'],
        data.logs.map((l) => [
          formatWhen(l.timestamp, o.zone, 'LLL d HH:mm:ss'),
          l.status.toUpperCase(),
          ...cols.map((c) => clip(logColumn(l.attributes, l as unknown as Record<string, unknown>, c), 80)),
          clip(l.message, 400),
        ]),
      );
    }
    case 'spans':
      if (!data.spans.length) return quote('No traces in this time range');
      return mdTable(
        ['Time', 'Service', 'Resource', 'Duration', 'Status'],
        data.spans.map((s) => [
          formatWhen(s.start, o.zone, 'LLL d HH:mm:ss'),
          s.service,
          clip(s.resource || s.name, 120),
          formatDuration(s.durationMs),
          s.status === 'error' ? `error${s.httpStatus ? ` ${s.httpStatus}` : ''}` : s.httpStatus ? String(s.httpStatus) : 'ok',
        ]),
        [false, false, false, true, false],
      );
    case 'events':
      if (!data.events.length) return quote('No events in this time range');
      return mdTable(
        ['Time', 'Kind', 'Event', 'Service'],
        data.events.map((e) => [
          formatWhen(e.ts, o.zone, 'LLL d HH:mm'),
          CHANGE_EVENT_KIND_LABELS[e.kind] ?? e.kind,
          clip(`${e.title}${e.version ? ` (${e.version})` : ''}`, 160),
          [e.service, e.env].filter(Boolean).join(' · ') || '—',
        ]),
      );
    case 'monitors': {
      if (!data.monitors.length) return quote('No monitors match this cell’s filters');
      const counts = new Map<string, number>();
      for (const m of data.monitors) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
      const line = [...counts].map(([s, n]) => `${n} ${s}`).join(' · ');
      return `${line}\n\n${mdTable(
        ['Monitor', 'Status', 'Type', 'Latency', 'Uptime'],
        data.monitors.map((m) => [m.name, m.status, m.type, m.lastLatencyMs === null ? '—' : formatDuration(m.lastLatencyMs), m.uptime === null ? '—' : `${Number(m.uptime.toFixed(2))}%`]),
        [false, false, false, true, true],
      )}`;
    }
    case 'slo': {
      const s = data.slo;
      const st = s.status;
      return [
        `**${mdCell(s.name)}**: target ${s.target}% over ${s.windowDays} days`,
        '',
        `- SLI: ${st.sli === null ? 'no data yet' : `${Number(st.sli.toFixed(3))}%${st.sli >= s.target ? ' (meeting target)' : ' (below target)'}`}`,
        `- Error budget left: ${budgetLeft(st.budgetRemaining, 1)}`,
        `- Burn rate: 1h ${st.burnRate1h === null ? '—' : `${st.burnRate1h.toFixed(1)}×`}, 6h ${st.burnRate6h === null ? '—' : `${st.burnRate6h.toFixed(1)}×`} (pages at ${s.pageBurnRate}×)`,
      ].join('\n');
    }
    case 'alerts':
      if (!data.alerts.length) return quote('No alerts. All quiet.');
      return mdTable(
        ['Alert', 'Severity', 'Status', 'Source', 'Opened'],
        data.alerts.map((a) => [`#${a.id} ${clip(a.summary, 140)}`, a.severity, a.status, a.monitorName ?? a.serviceName ?? a.source, formatWhen(a.createdAt, o.zone, 'LLL d HH:mm')]),
      );
    case 'alert': {
      const a = data.alert;
      const lines = [
        `**Alert #${a.id}**: ${mdCell(a.summary)}`,
        '',
        `- Status: ${a.status} · Severity: ${a.severity}`,
        `- Service: ${a.serviceName ?? '—'}${a.monitorName ? ` · Monitor: ${a.monitorName}` : ''}`,
        `- Opened: ${formatWhen(a.createdAt, o.zone)}`,
        ...(a.acknowledgedAt ? [`- Acknowledged: ${formatWhen(a.acknowledgedAt, o.zone)}${a.acknowledgedBy ? ` by ${a.acknowledgedBy}` : ''}`] : []),
        ...(a.resolvedAt ? [`- Resolved: ${formatWhen(a.resolvedAt, o.zone)}${a.resolvedBy ? ` by ${a.resolvedBy}` : ''}`] : []),
      ];
      if (a.details.trim()) lines.push('', '```', a.details.replace(/```/g, 'ˋˋˋ').slice(0, 4000), '```');
      if (a.logs.length) lines.push('', mdTable(['Time', 'Event', 'Message'], a.logs.map((l) => [formatWhen(l.at, o.zone, 'LLL d HH:mm'), l.event, `${clip(l.message, 300)}${l.user ? ` (${l.user})` : ''}`])));
      return lines.join('\n');
    }
    case 'incident': {
      const inc = data.incident;
      const lines = [
        `**${mdCell(inc.key)}: ${mdCell(inc.title)}**`,
        '',
        `- Severity: ${inc.severity} · State: ${inc.status || inc.state}`,
        `- Commander: ${inc.commander ?? '—'} · Services: ${inc.services.map((s) => s.name).join(', ') || '—'}`,
        `- Declared: ${formatWhen(inc.declaredAt, o.zone)}${inc.resolvedAt ? ` · Resolved: ${formatWhen(inc.resolvedAt, o.zone)}` : ''}`,
        ...(inc.impactStartedAt
          ? [
              `- Impact: ${formatWhen(inc.impactStartedAt, o.zone)} – ${inc.impactEndedAt ? `${formatWhen(inc.impactEndedAt, o.zone)} (${formatDuration(Date.parse(inc.impactEndedAt) - Date.parse(inc.impactStartedAt))})` : 'ongoing'}`,
            ]
          : []),
      ];
      if (inc.summary.trim()) lines.push('', '**Summary**', '', inc.summary.trim());
      if (inc.rootCause.trim()) lines.push('', '**Root cause**', '', inc.rootCause.trim());
      if (inc.updates.length) lines.push('', '**Status updates**', '', ...inc.updates.slice(0, 30).map((u) => `- ${formatWhen(u.at, o.zone, 'LLL d HH:mm')} · **${u.status}** ${u.message.replace(/\s+/g, ' ')}`));
      if (inc.timeline.length) lines.push('', '**Timeline**', '', ...inc.timeline.slice(0, 60).map((e) => `- ${formatWhen(e.at, o.zone, 'LLL d HH:mm')} · ${e.body.replace(/\s+/g, ' ')}${e.author ? ` (${e.author})` : ''}`));
      return lines.join('\n');
    }
  }
}

/** The notebook as one Markdown document. */
export function notebookMarkdown(nb: PageNotebook, results: Map<string, CellRenderResponse>, o: MarkdownOptions): string {
  const values = pageValues(nb.variables, o.values);
  const range = 'from' in nb.time ? formatRange(nb.time.from, nb.time.to, o.zone) : `past ${nb.time.preset}`;
  const meta = [
    ...(nb.owner ? [`By ${nb.owner.name}`] : []),
    ...(nb.updatedAt ? [`updated ${formatWhen(nb.updatedAt, o.zone)}`] : []),
    `time range ${range}`,
    ...nb.variables.map((v) => `$${v.name} = ${values[v.name] ?? '*'}`),
  ];
  const out = [`# ${nb.title.replace(/\n/g, ' ')}`, '', `_${meta.join(' · ').replace(/_/g, '\\_')}_`];
  if (nb.tags.length) out.push('', nb.tags.map((t) => `\`${t.replace(/`/g, '')}\``).join(' '));
  for (const cell of nb.cells) {
    if (cell.type === 'markdown') {
      const text = applyTitleVariables(cell.options.text, values).trim();
      if (cell.title.trim()) out.push('', `### ${applyTitleVariables(cell.title, values)}`);
      if (text) out.push('', text);
      continue;
    }
    const res = cellResult(cell, results);
    const title = cellTitle(cell, values);
    if (title) out.push('', `### ${title.replace(/\n/g, ' ')}`);
    const notes: string[] = [];
    if (res && cell.type !== 'image' && (cell.time || cell.snapshot)) notes.push(formatRange(res.from, res.to, o.zone));
    if (cell.snapshot) notes.push(`snapshot taken ${formatWhen(cell.snapshot.takenAt, o.zone)}`);
    if (notes.length) out.push('', `_${notes.join(' · ')}_`);
    const body = cellMarkdown(cell, res, o, title);
    if (body) out.push('', body);
  }
  out.push('', '---', '', `_Exported from Opsvorn on ${formatWhen(o.now, o.zone, 'LLL d, yyyy HH:mm ZZZZ')}._`, '');
  return out.join('\n');
}
