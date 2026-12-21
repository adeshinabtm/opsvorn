import clsx from 'clsx';
import { Check, ChevronRight, FlaskConical, Lock, Play, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { DEMO_PROVIDER_ID, formatTokens, type AiEvalCase, type AiEvalResult, type AiEvalRun } from '@shared/assistant';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { Badge, Button, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatMs, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { aiApi, useAiSettings, useEvals } from './api';
import { AnswerMarkdown } from './markdown';
import { AssistantNav, SectionLabel } from './util';

export function EvalsPage() {
  useDocumentTitle('Evals · Assistant');
  const admin = useCan('admin');
  return (
    <div>
      <PageHeader
        icon={<FlaskConical />}
        title="Evals"
        description="Check that a model can drive Opsvorn's tools before you route real work to it: scripted questions against your live data, scored on the tools it calls, the facts in its answer and the actions it proposes."
        className="mb-4"
      />
      <AssistantNav />
      {admin ? <EvalsBody /> : <EmptyState icon={<Lock />} title="Admins only" description="Ask an admin to run evals." />}
    </div>
  );
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const liveScore = (r: AiEvalRun) => (r.status === 'running' && r.results.length ? r.results.reduce((s, x) => s + x.score, 0) / r.results.length : r.score);

function EvalsBody() {
  const q = useEvals();
  const settings = useAiSettings();
  const [providerId, setProviderId] = useState('');
  const [selected, setSelected] = useState<string[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const run = useAction(() => aiApi.runEvals({ providerId: providerId || null, ...(selected ? { cases: selected } : {}) }), {
    invalidate: ['assistant'],
    success: (r) => `Running ${r.total} cases on ${r.provider.name}`,
    onSuccess: (r) => setOpen(r.id),
  });
  if (q.isLoading) return <LoadingState />;
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const { cases, runs } = q.data;
  const current = runs.find((r) => r.id === open) ?? runs[0] ?? null;
  const busy = runs.some((r) => r.status === 'running');
  const chosen = selected ?? cases.map((c) => c.id);
  const providers = settings.data?.providers ?? [];

  return (
    <div className="flex flex-col gap-4">
      <SectionCard title="New run" icon={<Play />} description="Each case is one chat turn with the full tool set. Write actions are proposed, never applied.">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              inputSize="sm"
              aria-label="Model"
              className="w-72"
              value={providerId}
              onChange={(e) => setProviderId(e.target.value)}
              options={[
                { value: '', label: 'Chat model (current routing)' },
                ...providers.map((p) => ({ value: p.id, label: `${p.name} · ${p.model}` })),
                { value: DEMO_PROVIDER_ID, label: settings.data?.builtin.name ?? 'Built-in model' },
              ]}
            />
            <Button size="sm" variant="primary" icon={<Play />} loading={run.isPending} disabled={busy || chosen.length === 0} onClick={() => run.mutate()}>
              Run {chosen.length} {chosen.length === 1 ? 'case' : 'cases'}
            </Button>
            {busy && <span className="text-[12px] text-zinc-500">One run at a time. Wait for the current run to finish.</span>}
          </div>
          <CasePicker cases={cases} chosen={chosen} onChange={(ids) => setSelected(ids.length === cases.length ? null : ids)} />
        </div>
      </SectionCard>

      <SectionCard title="Runs" bodyClassName="p-0">
        {!runs.length ? (
          <EmptyState compact icon={<FlaskConical />} title="No runs yet" description="Run the suite against the built-in model to see a baseline, then against your own models." />
        ) : (
          <Table>
            <THead>
              <TH>Model</TH>
              <TH>Score</TH>
              <TH>Passed</TH>
              <TH>Tokens</TH>
              <TH>Time</TH>
              <TH>Run by</TH>
              <TH>When</TH>
            </THead>
            <tbody>
              {runs.map((r) => (
                <TR key={r.id} onClick={() => setOpen(r.id)} selected={current?.id === r.id}>
                  <TD>
                    <div className="text-[13px] text-zinc-200">{r.provider.name}</div>
                    <div className="font-mono text-[11.5px] text-zinc-500">{r.provider.model}</div>
                  </TD>
                  <TD>
                    <ScoreBar run={r} />
                  </TD>
                  <TD className="tabular-nums">
                    {r.status === 'running' ? (
                      <span className="inline-flex items-center gap-1.5 text-zinc-400">
                        <Spinner className="size-3" />
                        {r.results.length}/{r.total}
                      </span>
                    ) : r.status === 'failed' ? (
                      <Badge tone="rose" title={r.error ?? undefined}>
                        Failed
                      </Badge>
                    ) : (
                      <span className={r.passed === r.total ? 'text-emerald-300' : 'text-zinc-300'}>
                        {r.passed}/{r.total}
                      </span>
                    )}
                  </TD>
                  <TD className="text-zinc-400 tabular-nums">{formatTokens(r.tokensIn + r.tokensOut)}</TD>
                  <TD className="text-zinc-400 tabular-nums">{r.status === 'running' ? '…' : formatMs(r.durationMs)}</TD>
                  <TD className="text-zinc-400">{r.createdBy?.name ?? 'System'}</TD>
                  <TD className="whitespace-nowrap text-zinc-500" title={formatDateTime(r.createdAt)}>
                    {relativeTime(r.createdAt)}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </SectionCard>

      {current && <RunDetail run={current} cases={cases} />}
    </div>
  );
}

function ScoreBar({ run }: { run: AiEvalRun }) {
  const s = liveScore(run);
  const tone = s >= 0.85 ? 'bg-emerald-400' : s >= 0.6 ? 'bg-amber-400' : 'bg-rose-400';
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-white/[0.06]">
        <div className={clsx('h-full rounded-full', tone, run.status === 'running' && 'opacity-60')} style={{ width: `${Math.max(2, s * 100)}%` }} />
      </div>
      <span className="text-[12.5px] text-zinc-300 tabular-nums">{run.status === 'running' && !run.results.length ? '…' : pct(s)}</span>
    </div>
  );
}

function CasePicker({ cases, chosen, onChange }: { cases: AiEvalCase[]; chosen: string[]; onChange: (ids: string[]) => void }) {
  const set = new Set(chosen);
  return (
    <details className="group rounded-lg border border-white/[0.06]">
      <summary className="flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[12.5px] text-zinc-400 select-none">
        <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
        Cases ({chosen.length} of {cases.length})
      </summary>
      <div className="border-t border-white/[0.06] px-3 py-2">
        <div className="mb-2 flex gap-3 text-[12px]">
          <button type="button" className="text-zinc-400 hover:text-zinc-200" onClick={() => onChange(cases.map((c) => c.id))}>
            Select all
          </button>
          <button type="button" className="text-zinc-400 hover:text-zinc-200" onClick={() => onChange([])}>
            Select none
          </button>
        </div>
        <ul className="grid grid-cols-1 gap-1 lg:grid-cols-2">
          {cases.map((c) => (
            <li key={c.id}>
              <label className="flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 hover:bg-white/[0.03]">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-[var(--color-accent-500)]"
                  checked={set.has(c.id)}
                  onChange={(e) => onChange(e.target.checked ? cases.filter((x) => set.has(x.id) || x.id === c.id).map((x) => x.id) : chosen.filter((id) => id !== c.id))}
                />
                <span className="min-w-0">
                  <span className="block text-[12.5px] text-zinc-300">{c.question}</span>
                  <span className="block font-mono text-[11px] text-zinc-600">
                    {c.expectTools.map((t) => (Array.isArray(t) ? t.join(' | ') : t)).join(', ')}
                    {c.expectAction ? ` · proposes ${c.expectAction}` : ''}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function RunDetail({ run, cases }: { run: AiEvalRun; cases: AiEvalCase[] }) {
  const byId = useMemo(() => new Map(run.results.map((r) => [r.caseId, r])), [run.results]);
  const pending = run.status === 'running' ? cases.filter((c) => !byId.has(c.id)).slice(0, run.total - run.results.length) : [];
  return (
    <SectionCard
      title={`${run.provider.name} · ${run.provider.model}`}
      description={
        run.status === 'running'
          ? `Running: ${run.results.length} of ${run.total} cases done`
          : run.status === 'failed'
            ? `Failed: ${run.error ?? 'unknown error'}`
            : `${run.passed} of ${run.total} passed · score ${pct(run.score)} · ${formatTokens(run.tokensIn)} in, ${formatTokens(run.tokensOut)} out · ${formatMs(run.durationMs)}`
      }
      bodyClassName="p-0"
    >
      <ul className="divide-y divide-white/[0.05]">
        {run.results.map((r) => (
          <ResultRow key={r.caseId} r={r} />
        ))}
        {pending.map((c, i) => (
          <li key={c.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px] text-zinc-500">
            {i === 0 ? <Spinner className="size-3.5" /> : <span className="size-3.5 rounded-full border border-white/10" />}
            {c.question}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function ResultRow({ r }: { r: AiEvalResult }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-white/[0.02]" aria-expanded={open}>
        <span className={clsx('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full', r.passed ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300')}>
          {r.passed ? <Check className="size-3" /> : <X className="size-3" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] text-zinc-200">{r.question}</span>
          <span className="mt-1 flex flex-wrap gap-1">
            {r.toolsCalled.map((t, i) => (
              <span key={`${t}-${i}`} className="rounded bg-white/[0.05] px-1.5 py-px font-mono text-[11px] text-zinc-400">
                {t}
              </span>
            ))}
            {r.missing.map((t) => (
              <span key={`m-${t}`} className="rounded bg-rose-500/10 px-1.5 py-px font-mono text-[11px] text-rose-300" title="Expected but not called">
                missing {t}
              </span>
            ))}
            {r.missingText.map((t) => (
              <span key={`t-${t}`} className="rounded bg-amber-500/10 px-1.5 py-px text-[11px] text-amber-300" title="Expected in the answer">
                no “{t}”
              </span>
            ))}
            {r.actions.map((a) => (
              <span key={`a-${a}`} className="rounded bg-sky-500/10 px-1.5 py-px font-mono text-[11px] text-sky-300" title="Proposed action">
                proposes {a}
              </span>
            ))}
          </span>
          {r.error && <span className="mt-1 block text-[12px] text-rose-300">{r.error}</span>}
        </span>
        <span className="shrink-0 text-right text-[12px] text-zinc-500 tabular-nums">
          <span className="block text-zinc-300">{pct(r.score)}</span>
          {formatMs(r.durationMs)}
        </span>
        <ChevronRight className={clsx('mt-0.5 size-4 shrink-0 text-zinc-600 transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="border-t border-white/[0.04] bg-black/20 px-11 py-3">
          <SectionLabel>Answer</SectionLabel>
          {r.answer ? <AnswerMarkdown source={r.answer} className="mt-1.5 text-[13px]" /> : <p className="mt-1 text-[12.5px] text-zinc-500">No answer.</p>}
        </div>
      )}
    </li>
  );
}
