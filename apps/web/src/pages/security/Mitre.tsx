import { clsx } from 'clsx';
import { ExternalLink, Grid3x3, Plus, ShieldCheck, Siren } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { MitreTacticCoverage, MitreTechniqueCoverage } from '@shared/siem';
import { ErrorState, LoadingState, Stat } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useMitreCoverage } from './api';
import { SecurityHeader } from './common';

type View = 'coverage' | 'signals';
type Selected = { tactic: MitreTacticCoverage; technique: MitreTechniqueCoverage };

const PRESETS = ['1d', '7d', '30d', '90d'];

function coverageClass(t: MitreTechniqueCoverage) {
  if (t.enabledRules >= 3) return 'border-emerald-400/40 bg-emerald-500/25 text-emerald-50';
  if (t.enabledRules === 2) return 'border-emerald-400/30 bg-emerald-500/[0.17] text-emerald-100';
  if (t.enabledRules === 1) return 'border-emerald-400/25 bg-emerald-500/10 text-emerald-100';
  if (t.rules > 0) return 'border-dashed border-amber-400/40 bg-amber-500/[0.06] text-amber-100';
  return 'border-zinc-800/80 bg-zinc-900/40 text-zinc-500';
}

function signalClass(t: MitreTechniqueCoverage, max: number) {
  if (!t.signals) return t.enabledRules ? 'border-zinc-700/70 bg-zinc-900/70 text-zinc-300' : 'border-zinc-800/80 bg-zinc-900/40 text-zinc-500';
  const f = Math.log(1 + t.signals) / Math.log(1 + Math.max(max, 1));
  if (f > 0.75) return 'border-rose-400/50 bg-rose-500/35 text-rose-50';
  if (f > 0.5) return 'border-rose-400/40 bg-rose-500/25 text-rose-50';
  if (f > 0.25) return 'border-rose-400/30 bg-rose-500/[0.16] text-rose-100';
  return 'border-rose-400/25 bg-rose-500/10 text-rose-100';
}

export default function MitrePage() {
  useDocumentTitle('MITRE ATT&CK coverage');
  const range = useTimeRange('30d');
  const coverage = useMitreCoverage(range.from, range.to);
  const [view, setView] = useState<View>('coverage');
  const [selected, setSelected] = useState<Selected | null>(null);
  const data = coverage.data;

  const stats = useMemo(() => {
    if (!data) return null;
    const tacticsCovered = data.tactics.filter((t) => t.techniques.some((x) => x.enabledRules > 0)).length;
    const disabledOnly = data.tactics.flatMap((t) => t.techniques).filter((x) => x.rules > 0 && x.enabledRules === 0);
    const signals = data.tactics.reduce((n, t) => n + t.signals, 0);
    const maxSignals = Math.max(0, ...data.tactics.flatMap((t) => t.techniques.map((x) => x.signals)));
    return { tacticsCovered, disabledOnly: new Set(disabledOnly.map((x) => x.id)).size, signals, maxSignals };
  }, [data]);

  return (
    <div>
      <SecurityHeader tab="mitre" actions={<TimeRangePicker value={range} presets={PRESETS} liveControl={false} />} />
      {coverage.error && !data ? (
        <ErrorState error={coverage.error} onRetry={() => void coverage.refetch()} />
      ) : !data || !stats ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Technique coverage"
              value={`${Math.round((data.coveredTechniques / Math.max(data.totalTechniques, 1)) * 100)}%`}
              sub={`${data.coveredTechniques} of ${data.totalTechniques} techniques have an enabled rule`}
              icon={<ShieldCheck />}
              tone={data.coveredTechniques ? 'emerald' : undefined}
            />
            <Stat label="Tactics covered" value={`${stats.tacticsCovered} / ${data.tactics.length}`} sub="With at least one enabled rule" icon={<Grid3x3 />} />
            <Stat
              label="Disabled coverage"
              value={formatNumber(stats.disabledOnly)}
              sub={stats.disabledOnly ? 'Techniques whose rules are all disabled' : 'Every mapped technique has an enabled rule'}
              tone={stats.disabledOnly ? 'amber' : undefined}
              to="/security/rules?enabled=disabled"
            />
            <Stat label="Signals" value={formatNumber(stats.signals)} sub={`Mapped to a tactic · ${range.label.toLowerCase()}`} icon={<Siren />} tone={stats.signals ? 'rose' : undefined} to="/security/signals?status=all" />
          </div>

          <Card className="p-0">
            <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/70 px-4 py-2.5">
              <SegmentedControl<View>
                size="sm"
                value={view}
                onChange={setView}
                options={[
                  { value: 'coverage', label: 'Rule coverage', icon: <ShieldCheck className="size-3.5" /> },
                  { value: 'signals', label: 'Signal heatmap', icon: <Siren className="size-3.5" /> },
                ]}
              />
              <Legend view={view} />
              <a
                href="https://attack.mitre.org/matrices/enterprise/"
                target="_blank"
                rel="noreferrer"
                className="ml-auto inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-300"
              >
                Enterprise ATT&CK <ExternalLink className="size-3" />
              </a>
            </div>
            <div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(184px,1fr))] items-start gap-x-1.5 gap-y-4 p-3">
                {data.tactics.map((tactic) => {
                  const covered = tactic.techniques.filter((t) => t.enabledRules > 0).length;
                  return (
                    <div key={tactic.id} className="flex min-w-0 flex-col gap-1.5">
                      <Link
                        to={`/security/rules?tactic=${tactic.id}`}
                        className="group rounded-md border border-zinc-800 bg-zinc-900 px-2 py-2 transition-colors hover:border-zinc-700"
                        title={`${tactic.name} (${tactic.id}) · ${pluralize(tactic.rules, 'rule')}`}
                      >
                        <div className="truncate text-[12px] font-semibold text-zinc-100 group-hover:text-zinc-50">{tactic.name}</div>
                        <div className="mt-0.5 flex items-center justify-between text-[10.5px] text-zinc-500">
                          <span className="tabular">
                            {covered}/{tactic.techniques.length} covered
                          </span>
                          {tactic.signals > 0 && <span className="tabular text-rose-300">{formatNumber(tactic.signals)} sig</span>}
                        </div>
                        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                          <div className="h-full rounded-full bg-emerald-400/70" style={{ width: `${(covered / Math.max(tactic.techniques.length, 1)) * 100}%` }} />
                        </div>
                      </Link>
                      {tactic.techniques.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setSelected({ tactic, technique: t })}
                          className={clsx(
                            'focus-ring group relative cursor-pointer rounded-md border px-2 py-1.5 text-left transition-[filter,border-color] hover:brightness-125',
                            view === 'coverage' ? coverageClass(t) : signalClass(t, stats.maxSignals),
                            selected?.technique.id === t.id && selected.tactic.id === tactic.id && 'ring-1 ring-accent-400',
                          )}
                          title={`${t.id} ${t.name}`}
                        >
                          <div className="flex items-center justify-between gap-1 text-[10px] opacity-70">
                            <span className="font-mono">{t.id}</span>
                            {view === 'coverage' ? (
                              t.rules > 0 && <span className="tabular">{t.enabledRules < t.rules ? `${t.enabledRules}/${t.rules}` : t.rules}</span>
                            ) : (
                              t.signals > 0 && <span className="font-semibold tabular opacity-100">{formatNumber(t.signals)}</span>
                            )}
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug font-medium">{t.name}</div>
                          {view === 'coverage' && t.signals > 0 && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-rose-400" aria-label={pluralize(t.signals, 'signal')} />}
                        </button>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>
          </Card>
        </div>
      )}
      <TechniqueDrawer selected={selected} onClose={() => setSelected(null)} rangeParam={range.preset ? `t=${range.preset}` : `from=${Math.floor(range.from)}&to=${Math.ceil(range.to)}`} />
    </div>
  );
}

function Legend({ view }: { view: View }) {
  const items =
    view === 'coverage'
      ? [
          { cls: 'border-zinc-800 bg-zinc-900/40', label: 'No rule' },
          { cls: 'border-dashed border-amber-400/40 bg-amber-500/[0.06]', label: 'Rules disabled' },
          { cls: 'border-emerald-400/25 bg-emerald-500/10', label: '1 rule' },
          { cls: 'border-emerald-400/30 bg-emerald-500/[0.17]', label: '2 rules' },
          { cls: 'border-emerald-400/40 bg-emerald-500/25', label: '3+ rules' },
        ]
      : [
          { cls: 'border-zinc-800 bg-zinc-900/40', label: 'No signals' },
          { cls: 'border-rose-400/25 bg-rose-500/10', label: 'Few' },
          { cls: 'border-rose-400/40 bg-rose-500/25', label: 'Many' },
          { cls: 'border-rose-400/50 bg-rose-500/35', label: 'Most' },
        ];
  return (
    <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500">
      {items.map((i) => (
        <span key={i.label} className="inline-flex items-center gap-1.5">
          <span className={clsx('size-3 rounded-[3px] border', i.cls)} />
          {i.label}
        </span>
      ))}
      {view === 'coverage' && (
        <span className="inline-flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-rose-400" /> Signals in range
        </span>
      )}
    </div>
  );
}

function TechniqueDrawer({ selected, onClose, rangeParam }: { selected: Selected | null; onClose: () => void; rangeParam: string }) {
  const isAdmin = useCan('admin');
  if (!selected) return null;
  const { tactic, technique: t } = selected;
  const url = `https://attack.mitre.org/techniques/${t.id.replace('.', '/')}/`;
  return (
    <Drawer
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <span className="font-mono text-zinc-400">{t.id}</span> {t.name}
        </span>
      }
      description={`${tactic.name} (${tactic.id})`}
      footer={
        <>
          <ButtonLink to={`/security/rules?technique=${t.id}&tactic=${tactic.id}`} variant="secondary" size="sm" onClick={onClose}>
            View rules
          </ButtonLink>
          {t.signals > 0 && (
            <ButtonLink to={`/security/signals?tactic=${tactic.id}&status=all&${rangeParam}`} variant="secondary" size="sm" onClick={onClose}>
              View signals
            </ButtonLink>
          )}
          {isAdmin && (
            <ButtonLink to={`/security/rules/new?technique=${t.id}&tactic=${tactic.id}`} variant={t.enabledRules ? 'ghost' : 'primary'} size="sm" icon={<Plus />} onClick={onClose}>
              New rule
            </ButtonLink>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          {t.enabledRules > 0 ? (
            <Badge tone="emerald" icon={<ShieldCheck />}>
              Covered by {pluralize(t.enabledRules, 'enabled rule')}
            </Badge>
          ) : t.rules > 0 ? (
            <Badge tone="amber">{pluralize(t.rules, 'rule')}, all disabled</Badge>
          ) : (
            <Badge>No detection rule</Badge>
          )}
          {t.signals > 0 && (
            <Badge tone="rose" icon={<Siren />}>
              {pluralize(t.signals, 'signal')} in range
            </Badge>
          )}
          <a href={url} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
            attack.mitre.org <ExternalLink className="size-3" />
          </a>
        </div>
        {t.ruleNames.length > 0 ? (
          <div>
            <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Mapped rules</div>
            <ul className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
              {t.ruleNames.map((n) => (
                <li key={n} className="px-3 py-2 text-[13px] text-zinc-200">
                  {n}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-zinc-400">
            Nothing detects this technique yet. Rules map to a technique in the <span className="text-zinc-200">Describe the rule</span> step of the rule editor.
          </p>
        )}
      </div>
    </Drawer>
  );
}
