// Scanner tab: runs the saved rules on any text and shows what would be stored.
import { PIPELINE_LIMITS, type SdsScanResult } from '@shared/pipelines';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { BookOpen, EyeOff, RotateCcw, ScanSearch, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { CopyButton, EmptyState, ErrorState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { MultiSelect, SegmentedControl, Textarea } from '../../components/form';
import { Button, ButtonLink, Spinner } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { sdsApi, useSdsRules } from './api';
import { ActionBadge, DOT_COLORS, HighlightedText, ruleColors, SdsHeader, useSdsHref } from './common';

const SAMPLE = [
  '09:21:07 INFO  checkout  charged card 4111 1111 1111 1111 for order 1042, receipt to ada.lovelace@example.com',
  '09:21:09 WARN  auth      login from 203.0.113.42 rejected for grace@example.org',
  '09:21:12 ERROR payments  upstream call with Authorization: Bearer 8f14e45fceea167a5a36dedd4bea2543 failed: 502',
  '09:21:15 DEBUG deploy    using credentials AKIAIOSFODNN7EXAMPLE',
  '09:21:18 INFO  kyc       kyc check for ssn 123-45-6789 passed',
].join('\n');

type Mode = 'enabled' | 'chosen';
type ScanResult = SdsScanResult & { text: string };

export function ScannerTab() {
  useDocumentTitle('Sensitive data scanner');
  const href = useSdsHref();
  const rules = useSdsRules();
  const list = rules.data ?? [];
  const enabled = list.filter((r) => r.enabled);
  const [text, setText] = useState(SAMPLE);
  const [mode, setMode] = useState<Mode>('enabled');
  const [chosen, setChosen] = useState<string[]>([]);

  const runnable = mode === 'enabled' ? enabled.length > 0 : chosen.length > 0;
  const key = useDebounced(text.trim() && runnable ? JSON.stringify([text, mode === 'chosen' ? chosen : null]) : '', 400);
  const scan = useQuery({
    queryKey: ['sensitive-data', 'scan', key],
    queryFn: async (): Promise<ScanResult> => {
      const [t, ids] = JSON.parse(key) as [string, string[] | null];
      return { ...(await sdsApi.scan(t, ids ?? undefined)), text: t };
    },
    enabled: Boolean(key),
    retry: false,
    placeholderData: keepPreviousData,
  });
  const data = key ? scan.data : undefined;
  const colors = data ? ruleColors(data.matches) : undefined;
  const byRule = new Map<string, { name: string; count: number }>();
  for (const m of data?.matches ?? []) {
    const k = m.ruleId ?? m.ruleName;
    byRule.set(k, { name: m.ruleName, count: (byRule.get(k)?.count ?? 0) + 1 });
  }
  const ruleById = new Map(list.map((r) => [r.id, r]));

  return (
    <>
      <SdsHeader tab="scanner" />
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <SectionCard
          title="Sample"
          icon={<ScanSearch />}
          description="Paste logs, a request body or a stack trace. Nothing is stored."
          bodyClassName="flex flex-col gap-3 p-4"
          actions={
            text !== SAMPLE ? (
              <Button size="xs" variant="ghost" icon={<RotateCcw />} onClick={() => setText(SAMPLE)}>
                Example
              </Button>
            ) : undefined
          }
        >
          <Textarea
            mono
            rows={12}
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={PIPELINE_LIMITS.maxScanLength}
            spellCheck={false}
            aria-label="Sample text"
            placeholder="Paste text to scan"
          />
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl<Mode>
              size="sm"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'enabled', label: 'Enabled rules', count: enabled.length },
                { value: 'chosen', label: 'Choose rules' },
              ]}
            />
            <span className="ml-auto text-[11px] text-zinc-600 tabular-nums">
              {formatNumber(text.length)} / {formatNumber(PIPELINE_LIMITS.maxScanLength)}
            </span>
          </div>
          {mode === 'chosen' && (
            <MultiSelect
              value={chosen}
              onChange={setChosen}
              placeholder="Pick rules, including turned-off ones"
              emptyText="No rules yet"
              options={list.map((r) => ({ value: r.id, label: r.name, hint: r.enabled ? undefined : 'off' }))}
            />
          )}
          <p className="text-xs text-zinc-500">
            Rules run on the text as if it were a log message, in order. Their scope, signals and field settings don’t apply here.
          </p>
        </SectionCard>

        <SectionCard
          title="Result"
          icon={<ShieldCheck />}
          description="What would be stored, archived and forwarded"
          bodyClassName="flex flex-col gap-4 p-4"
          actions={data && data.matches.length > 0 ? <CopyButton text={data.output} label="Copy output" size="xs" /> : undefined}
        >
          {rules.isLoading ? (
            <div className="flex h-40 items-center justify-center">
              <Spinner />
            </div>
          ) : rules.error ? (
            <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
          ) : list.length === 0 ? (
            <EmptyState
              compact
              icon={<EyeOff />}
              title="No rules to run yet"
              description="Add rules from the library, then come back to see what they catch."
              action={
                <ButtonLink to={href('library')} size="sm" variant="primary" icon={<BookOpen />}>
                  Browse the library
                </ButtonLink>
              }
            />
          ) : !runnable ? (
            <p className="py-10 text-center text-sm text-zinc-500">{mode === 'enabled' ? 'All rules are turned off. Choose rules to run them anyway.' : 'Choose at least one rule.'}</p>
          ) : !text.trim() ? (
            <p className="py-10 text-center text-sm text-zinc-500">Paste some text to scan.</p>
          ) : scan.error ? (
            <ErrorState error={scan.error} onRetry={() => void scan.refetch()} />
          ) : !data ? (
            <div className="flex h-40 items-center justify-center">
              <Spinner />
            </div>
          ) : (
            <div className={clsx('flex flex-col gap-4 transition-opacity', scan.isFetching && 'opacity-60')}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                <span className={clsx('font-medium', data.matches.length ? 'text-violet-200' : 'text-emerald-300')}>
                  {data.matches.length ? `${data.matches.length} ${data.matches.length === 1 ? 'finding' : 'findings'}` : 'Nothing sensitive found'}
                </span>
                {[...byRule.entries()].map(([k, v]) => (
                  <span key={k} className="flex items-center gap-1.5 text-zinc-400">
                    <span className={clsx('size-2 rounded-full', DOT_COLORS[colors?.get(k) ?? 0])} />
                    {v.name}
                    <span className="text-zinc-600 tabular-nums">×{v.count}</span>
                  </span>
                ))}
                <span className="ml-auto text-zinc-600 tabular-nums">{data.tookMs < 1 ? '<1' : data.tookMs.toFixed(1)} ms</span>
              </div>
              <div>
                <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Found</div>
                <HighlightedText text={data.text} matches={data.matches} side="input" colors={colors} className="max-h-72 overflow-y-auto rounded-md border border-zinc-800 bg-zinc-950/70 px-3 py-2" />
              </div>
              <div>
                <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Stored as</div>
                <HighlightedText text={data.output} matches={data.matches} side="output" colors={colors} className="max-h-72 overflow-y-auto rounded-md border border-zinc-800 bg-zinc-950/70 px-3 py-2" />
              </div>
              {data.matches.length > 0 && (
                <div className="-mx-4 border-t border-zinc-800/70">
                  <Table className="[&_table]:table-fixed">
                    <THead>
                      <TH className="w-[32%]">Rule</TH>
                      <TH className="w-[22%]">Action</TH>
                      <TH>Found</TH>
                      <TH>Stored as</TH>
                    </THead>
                    <tbody>
                      {data.matches.map((m, i) => {
                        const rule = m.ruleId ? ruleById.get(m.ruleId) : undefined;
                        return (
                          <TR key={i}>
                            <TD>
                              <span className="flex min-w-0 items-center gap-2" title={m.ruleName}>
                                <span className={clsx('size-2 shrink-0 rounded-full', DOT_COLORS[colors?.get(m.ruleId ?? m.ruleName) ?? 0])} />
                                {rule ? (
                                  <Link to={`/sensitive-data/rules/${rule.id}`} className="truncate text-zinc-200 hover:text-accent-200">
                                    {m.ruleName}
                                  </Link>
                                ) : (
                                  <span className="truncate">{m.ruleName}</span>
                                )}
                              </span>
                            </TD>
                            <TD>{rule && <ActionBadge action={rule.action} />}</TD>
                            <TD className="truncate font-mono text-[11px] text-zinc-400" title={data.text.slice(m.start, m.end)}>
                              {data.text.slice(m.start, m.end)}
                            </TD>
                            <TD className="truncate font-mono text-[11px] text-zinc-200" title={data.output.slice(m.outStart, m.outEnd)}>
                              {data.output.slice(m.outStart, m.outEnd)}
                            </TD>
                          </TR>
                        );
                      })}
                    </tbody>
                  </Table>
                </div>
              )}
            </div>
          )}
        </SectionCard>
      </div>
    </>
  );
}
