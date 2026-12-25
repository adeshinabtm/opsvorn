import type { NamingScheme, PackDetail, PackLogInfo, PackLogSample, PackMetricInfo } from '@shared/packs';
import { clsx } from 'clsx';
import { ArrowDown, ChartLine, CircleCheck, CircleDashed, ScrollText, Star, Workflow } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge, type BadgeTone } from '../../components/ui';
import { titleCase, pluralize } from '../../lib/format';
import { plural, SchemePicker, schemeLabel } from './parts';

export function DataTab({ pack, loading, onScheme }: { pack: PackDetail; loading: boolean; onScheme: (s: NamingScheme) => void }) {
  return (
    <div className="flex flex-col gap-5">
      {pack.metrics.length > 0 && <MetricsCard pack={pack} loading={loading} onScheme={onScheme} />}
      {pack.logs.length > 0 && <LogsCard pack={pack} />}
    </div>
  );
}

// ---------------------------------------------------------------- metrics

function MetricsCard({ pack, loading, onScheme }: { pack: PackDetail; loading: boolean; onScheme: (s: NamingScheme) => void }) {
  const [q, setQ] = useState('');
  const scheme = pack.previewScheme;
  const receiving = pack.metrics.filter((m) => m.receiving).length;
  const pct = Math.round((receiving / pack.metrics.length) * 100);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return pack.metrics;
    return pack.metrics.filter((m) => `${Object.values(m.names).join(' ')} ${m.name} ${m.description}`.toLowerCase().includes(needle));
  }, [pack.metrics, q]);
  return (
    <SectionCard
      title="Metrics"
      icon={<ChartLine />}
      description={
        <span className="inline-flex items-center gap-2">
          <span className="inline-block h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
            <span className={clsx('block h-full rounded-full', receiving ? 'bg-emerald-400' : 'bg-zinc-700')} style={{ width: `${pct}%` }} />
          </span>
          {receiving} of {pack.metrics.length} received in the last 24 hours
        </span>
      }
      actions={<SchemePicker pack={pack} loading={loading} onScheme={onScheme} />}
      bodyClassName="p-0"
    >
      {pack.metrics.length > 8 && (
        <div className="border-b border-zinc-800/70 px-4 py-2.5">
          <SearchInput value={q} onChange={setQ} placeholder={`Filter ${pluralize(pack.metrics.length, 'metric')}…`} className="sm:w-72" />
        </div>
      )}
      <Table>
        <THead>
          <TH>{schemeLabel(scheme)} name</TH>
          <TH>Type</TH>
          <TH>Unit</TH>
          <TH className="text-right">Status</TH>
        </THead>
        <tbody>
          {rows.map((m) => (
            <MetricRow key={m.name} metric={m} scheme={scheme} />
          ))}
          {!rows.length && (
            <TR>
              <TD colSpan={4} className="py-6 text-center text-xs text-zinc-500">
                No metrics match “{q.trim()}”.
              </TD>
            </TR>
          )}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function MetricRow({ metric: m, scheme }: { metric: PackMetricInfo; scheme: NamingScheme }) {
  const name = m.names[scheme];
  const others = Object.entries(m.names).filter(([s, n]) => s !== scheme && n && n !== name);
  return (
    <TR>
      <TD className="max-w-0 min-w-80">
        <div className="flex items-center gap-1.5">
          {m.key && <Star className="size-3 shrink-0 fill-amber-400/80 text-amber-400" aria-label="Key metric" />}
          {name ? (
            <span className="truncate font-mono text-xs text-zinc-100" title={others.map(([s, n]) => `${schemeLabel(s as NamingScheme)}: ${n}`).join('\n') || undefined}>
              {name}
            </span>
          ) : (
            <span className="truncate font-mono text-xs text-zinc-500" title={`No ${schemeLabel(scheme)} equivalent`}>
              {m.name} <span className="font-sans text-[11px] text-zinc-600">(not in {schemeLabel(scheme)})</span>
            </span>
          )}
        </div>
        <p className="mt-0.5 truncate text-[11px] text-zinc-500" title={m.description}>
          {m.description}
        </p>
      </TD>
      <TD className="text-xs text-zinc-400">{titleCase(m.type)}</TD>
      <TD className="text-xs text-zinc-400">{m.unit ?? '—'}</TD>
      <TD className="text-right">
        {m.receiving ? (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
            <CircleCheck className="size-3.5" />
            Receiving
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
            <CircleDashed className="size-3.5" />
            Not seen
          </span>
        )}
      </TD>
    </TR>
  );
}

// ---------------------------------------------------------------- logs

function LogsCard({ pack }: { pack: PackDetail }) {
  const seen = new Map((pack.detection?.logSources ?? []).map((l) => [l.source, l]));
  return (
    <SectionCard
      title="Logs"
      icon={<ScrollText />}
      description={`Each source gets a log pipeline that parses its lines into a status, a service and searchable attributes.`}
      actions={
        pack.installation && (
          <Link to="/logs/pipelines" className="text-xs text-zinc-500 transition-colors hover:text-zinc-200">
            Log pipelines
          </Link>
        )
      }
      bodyClassName="flex flex-col divide-y divide-zinc-800/70"
    >
      {pack.logs.map((l) => (
        <LogSource key={l.source} log={l} seen={seen.get(l.source)} />
      ))}
    </SectionCard>
  );
}

function LogSource({ log: l, seen }: { log: PackLogInfo; seen?: { lastSeenAt: string; count: number } }) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Workflow className="size-4 shrink-0 text-zinc-500" />
          <span className="text-[13px] font-medium text-zinc-100">{l.title}</span>
          <code className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[11px] text-zinc-300">{l.filter}</code>
          <span className="text-[11px] text-zinc-500">{plural(l.processors, 'processor')}</span>
        </div>
        {seen ? (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
            <CircleCheck className="size-3.5" />
            {plural(seen.count, 'line')} in 24 h · last <RelativeTime value={seen.lastSeenAt} />
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
            <CircleDashed className="size-3.5" />
            Not seen
          </span>
        )}
      </div>
      {l.samples.map((s, i) => (
        <Sample key={i} sample={s} />
      ))}
    </div>
  );
}

const STATUS_TONES: Record<string, BadgeTone> = { critical: 'rose', error: 'rose', warn: 'amber', info: 'sky', debug: 'neutral', trace: 'neutral' };

function flatten(value: unknown, prefix = '', out: Array<[string, string]> = [], depth = 0): Array<[string, string]> {
  if (value && typeof value === 'object' && !Array.isArray(value) && depth < 4) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out, depth + 1);
  } else if (prefix) {
    out.push([prefix, typeof value === 'string' ? value : JSON.stringify(value)]);
  }
  return out;
}

function Sample({ sample: s }: { sample: PackLogSample }) {
  const attrs = flatten(s.attributes);
  const tags = Object.entries(s.tags);
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800">
      <pre className="overflow-x-auto bg-zinc-950 px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-400">{s.raw}</pre>
      <div className="flex items-center gap-1.5 border-y border-zinc-800/70 bg-zinc-900/50 px-3 py-1 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">
        <ArrowDown className="size-3" />
        Parsed by the pipeline
      </div>
      <div className="flex flex-col gap-2 bg-zinc-950/30 px-3 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge tone={STATUS_TONES[s.status] ?? 'neutral'}>{s.status}</Badge>
          {s.service && <span className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[11px] text-zinc-300">service:{s.service}</span>}
          <span className="min-w-0 text-xs break-words text-zinc-200">{s.message}</span>
        </div>
        {(attrs.length > 0 || tags.length > 0) && (
          <div className="flex flex-wrap gap-1">
            {attrs.map(([k, v]) => (
              <span key={`a:${k}`} className="max-w-full truncate rounded border border-zinc-800 bg-zinc-900 px-1.5 py-px font-mono text-[11px]" title={`@${k}: ${v}`}>
                <span className="text-accent-300">@{k}</span>
                <span className="text-zinc-500">:</span>
                <span className="text-zinc-300">{v}</span>
              </span>
            ))}
            {tags.map(([k, v]) => (
              <span key={`t:${k}`} className="max-w-full truncate rounded border border-zinc-800 bg-zinc-900 px-1.5 py-px font-mono text-[11px]" title={`${k}:${v}`}>
                <span className="text-sky-300">{k}</span>
                <span className="text-zinc-500">:</span>
                <span className="text-zinc-300">{v}</span>
              </span>
            ))}
          </div>
        )}
        {s.errors.length > 0 && (
          <ul className="text-[11px] text-rose-300">
            {s.errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
