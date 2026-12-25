// The evidence a fix session gathered: cited items, stack frames with code, commits, traces, logs and the problem itself.
import { clsx } from 'clsx';
import { ArrowUpRight, FileCode2, GitCommitHorizontal, Waypoints } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  AUTOFIX_PROBLEM_LABELS,
  type AutofixEvidence,
  type AutofixEvidenceItem,
  type AutofixEvidenceKind,
  type AutofixFrame,
} from '@shared/autofix';
import { CodeBlock, DescriptionList, RelativeTime } from '../../components/data';
import { Badge } from '../../components/ui';
import { formatDateTime, formatMs, formatNumber, formatPct, pluralize } from '../../lib/format';
import { shortSha } from './parts';

export const EVIDENCE_KIND_LABELS: Record<AutofixEvidenceKind, string> = {
  error: 'Error',
  frame: 'Stack frame',
  code: 'Code',
  commit: 'Commit',
  deploy: 'Deployment',
  trace: 'Trace',
  log: 'Logs',
  variable: 'Variables',
  test: 'Test',
  query: 'Query',
  recommendation: 'Recommendation',
  finding: 'Finding',
  metric: 'Metric',
};

const MAPPING_LABELS: Record<NonNullable<AutofixFrame['mappedBy']>, string> = {
  exact: 'Exact path',
  rule: 'Path mapping rule',
  prefix: 'Prefix match',
  suffix: 'Suffix match',
  source_map: 'Source map',
};

const REF_KIND_LABELS: Record<NonNullable<AutofixEvidence['refKind']>, string> = {
  deployed_commit: 'the deployed commit',
  default_branch: 'the default branch',
  given: 'the given ref',
};

/** Wraps long code between words, and inside a word only when it can't fit (CodeBlock's wrap breaks anywhere). */
const WORD_WRAP = '[&_pre]:[word-break:normal] [&_pre]:[overflow-wrap:anywhere]';

/** In-app paths use the router; provider URLs open in a new tab. */
export function SmartLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  if (href.startsWith('/') && !href.startsWith('//'))
    return (
      <Link to={href} className={className}>
        {children}
      </Link>
    );
  if (!/^https?:\/\//i.test(href)) return <span className={className}>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={className}>
      {children}
    </a>
  );
}

function Section({ title, icon, children, aside }: { title: ReactNode; icon?: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        {icon && <span className="text-zinc-500 [&_svg]:size-3.5">{icon}</span>}
        <h3 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">{title}</h3>
        {aside && <div className="ml-auto">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

export function EvidenceItems({ items, focus }: { items: AutofixEvidenceItem[]; focus?: string | null }) {
  return (
    <ol className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
      {items.map((it) => (
        <li key={it.id} id={`evidence-${it.id}`} className={clsx('flex items-start gap-3 px-3 py-2', focus === it.id && 'bg-accent-500/[0.06]')}>
          <span className="mt-px inline-flex h-[18px] min-w-[26px] items-center justify-center rounded bg-accent-500/15 px-1 font-mono text-[10.5px] font-semibold text-accent-200 ring-1 ring-accent-500/30">
            {it.id}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-[11px] text-zinc-500">{EVIDENCE_KIND_LABELS[it.kind] ?? it.kind}</span>
              {it.url ? (
                <SmartLink href={it.url} className="inline-flex min-w-0 items-center gap-1 truncate text-[13px] text-zinc-200 hover:text-zinc-50 hover:underline">
                  <span className="truncate">{it.title}</span>
                  <ArrowUpRight className="size-3 shrink-0 text-zinc-500" />
                </SmartLink>
              ) : (
                <span className="truncate text-[13px] text-zinc-200">{it.title}</span>
              )}
            </div>
            {it.detail && <p className="mt-0.5 line-clamp-3 text-xs break-words whitespace-pre-wrap text-zinc-500">{it.detail}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function frameLocation(f: AutofixFrame) {
  const file = f.original?.file ?? f.file ?? '?';
  const line = f.original?.line ?? f.line;
  return `${file}${line ? `:${line}` : ''}`;
}

function FrameView({ f, index, variables }: { f: AutofixFrame; index: number; variables: AutofixEvidence['variables'] }) {
  const line = f.original?.line ?? f.line;
  const vars = variables.filter((v) => v.frame === index);
  return (
    <div className={clsx('overflow-hidden rounded-lg border', f.snippet ? 'border-zinc-800' : 'border-zinc-800/60')}>
      <div className={clsx('flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs', f.snippet ? 'bg-zinc-900/70' : 'bg-transparent')}>
        <span className={clsx('font-mono', f.inApp ? 'text-zinc-200' : 'text-zinc-500')}>{f.fn ?? '<anonymous>'}</span>
        <span className="text-zinc-600">at</span>
        <span className="min-w-0 truncate font-mono text-zinc-400">{frameLocation(f)}</span>
        {!f.inApp && <Badge tone="neutral">library</Badge>}
        {f.path && (
          <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-zinc-500" title={f.mappedBy ? MAPPING_LABELS[f.mappedBy] : undefined}>
            <FileCode2 className="size-3" />
            <span className="font-mono text-zinc-400">{f.path}</span>
            {f.mappedBy && f.mappedBy !== 'exact' && <span>({MAPPING_LABELS[f.mappedBy].toLowerCase()})</span>}
          </span>
        )}
      </div>
      {f.snippet && (
        <div className="overflow-x-auto border-t border-zinc-800 bg-zinc-950/70">
          <table className="w-full border-collapse font-mono text-[12px] leading-5">
            <tbody>
              {f.snippet.lines.map((text, i) => {
                const n = f.snippet!.start + i;
                const hit = n === line;
                return (
                  <tr key={n} className={hit ? 'bg-rose-500/10' : undefined}>
                    <td className={clsx('w-12 border-r border-zinc-800/70 px-2 text-right select-none', hit ? 'text-rose-300' : 'text-zinc-600')}>{n}</td>
                    <td className={clsx('px-3 whitespace-pre', hit ? 'text-rose-100' : 'text-zinc-300')}>{text || ' '}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {vars.length > 0 && (
        <div className="border-t border-zinc-800 px-3 py-2">
          <div className="mb-1 text-[11px] font-medium text-zinc-500">Variables at this frame</div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-xs">
            {vars.map((v) => (
              <div key={v.name} className="contents">
                <dt className="text-sky-300">{v.name}</dt>
                <dd className="truncate text-zinc-300" title={v.value}>
                  {v.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

export function EvidencePanel({ e }: { e: AutofixEvidence }) {
  const loose = e.variables.filter((v) => v.frame < 0 || v.frame >= e.frames.length);
  return (
    <div className="space-y-5">
      <DescriptionList
        items={[
          ['Problem', AUTOFIX_PROBLEM_LABELS[e.problem]],
          e.service && ['Service', <span className="font-mono">{e.service}</span>],
          e.env && ['Environment', <span className="font-mono">{e.env}</span>],
          e.version && ['Version', <span className="font-mono">{shortSha(e.version)}</span>],
          e.repo && [
            'Code read at',
            <span>
              <span className="font-mono">{e.repo}</span>
              {e.ref && (
                <>
                  {' @ '}
                  <span className="font-mono">{shortSha(e.ref)}</span>
                </>
              )}
              {e.refKind && <span className="text-zinc-500"> ({REF_KIND_LABELS[e.refKind]})</span>}
            </span>,
          ],
          e.sourceUrl && [
            'In Opsvorn',
            <SmartLink href={e.sourceUrl} className="inline-flex items-center gap-1 text-accent-300 hover:underline">
              Open the source <ArrowUpRight className="size-3" />
            </SmartLink>,
          ],
        ]}
      />

      {e.items.length > 0 && (
        <Section title="Cited evidence">
          <EvidenceItems items={e.items} />
        </Section>
      )}

      {e.error && (
        <Section
          title="Error"
          aside={
            e.error.count !== null && (
              <span className="text-xs text-zinc-500">
                {formatNumber(e.error.count)} event{e.error.count === 1 ? '' : 's'}
                {e.error.lastSeen && (
                  <>
                    {' · last '}
                    <RelativeTime value={e.error.lastSeen} />
                  </>
                )}
              </span>
            )
          }
        >
          <div className="rounded-lg border border-rose-500/20 bg-rose-500/[0.05] px-3 py-2 font-mono text-[13px] break-words text-rose-100">
            <span className="font-semibold">{e.error.type}</span>: {e.error.message}
          </div>
        </Section>
      )}

      {e.frames.length > 0 && (
        <Section title="Stack" aside={<span className="text-xs text-zinc-500">{pluralize(e.frames.length, 'frame')}</span>}>
          <div className="space-y-2">
            {e.frames.map((f, i) => (
              <FrameView key={i} f={f} index={i} variables={e.variables} />
            ))}
          </div>
        </Section>
      )}

      {loose.length > 0 && (
        <Section title="Variables">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 rounded-lg border border-zinc-800 px-3 py-2 font-mono text-xs">
            {loose.map((v) => (
              <div key={v.name} className="contents">
                <dt className="text-sky-300">{v.name}</dt>
                <dd className="truncate text-zinc-300">{v.value}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}

      {e.test && (
        <Section title="Test">
          <DescriptionList
            items={[
              ['Name', <span className="font-mono">{e.test.name}</span>],
              e.test.suite && ['Suite', e.test.suite],
              e.test.file && ['File', <span className="font-mono">{e.test.file}</span>],
              ['Failures', formatNumber(e.test.failures)],
              e.test.flakes > 0 && ['Flakes', `${formatNumber(e.test.flakes)}${e.test.flakeRate !== null ? ` (${formatPct(e.test.flakeRate * 100, 1)} of runs)` : ''}`],
              e.test.quarantined && ['Quarantined', 'Yes'],
            ]}
          />
          {e.test.lastError && <CodeBlock code={e.test.lastError} label="Last failure" wrap className={WORD_WRAP} />}
        </Section>
      )}

      {e.query && (
        <Section title="Query">
          <DescriptionList
            items={[
              ['Table', <span className="font-mono">{[e.query.schema, e.query.table].filter(Boolean).join('.')}</span>],
              e.query.database && ['Database', e.query.database],
              e.query.columns.length > 0 && ['Columns', <span className="font-mono">{e.query.columns.join(', ')}</span>],
              e.query.meanMs !== null && ['Mean time', formatMs(e.query.meanMs)],
              e.query.calls !== null && ['Calls', formatNumber(e.query.calls)],
              e.query.rowsPerScan !== null && ['Rows per scan', formatNumber(Math.round(e.query.rowsPerScan))],
            ]}
          />
          <CodeBlock code={e.query.statement} label="Statement" wrap className={WORD_WRAP} />
        </Section>
      )}

      {e.workload && (
        <Section title="Workload">
          <DescriptionList
            items={[
              ['Workload', <span className="font-mono">{e.workload.key}</span>],
              e.workload.cluster && ['Cluster', e.workload.cluster],
              e.workload.namespace && ['Namespace', <span className="font-mono">{e.workload.namespace}</span>],
              e.workload.kind && ['Kind', e.workload.kind],
              ['Recommendation', e.workload.action],
              e.workload.savingsMonthly !== null && [
                'Savings',
                <span className="text-emerald-300">{e.workload.savingsMonthly.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })} a month</span>,
              ],
            ]}
          />
        </Section>
      )}

      {e.finding && (
        <Section title="Finding">
          <DescriptionList
            items={[
              ['Rule', <span className="font-mono">{e.finding.rule}</span>],
              ['Severity', e.finding.severity],
              ['Message', e.finding.message],
              e.finding.file && ['Location', <span className="font-mono">{`${e.finding.file}${e.finding.line ? `:${e.finding.line}` : ''}`}</span>],
              e.finding.package && [
                'Package',
                <span className="font-mono">
                  {e.finding.package}
                  {e.finding.version && `@${e.finding.version}`}
                  {e.finding.fixedVersion && <span className="text-emerald-300"> → {e.finding.fixedVersion}</span>}
                </span>,
              ],
              e.finding.cve && ['CVE', <span className="font-mono">{e.finding.cve}</span>],
            ]}
          />
        </Section>
      )}

      {e.commits.length > 0 && (
        <Section title="Recent commits" icon={<GitCommitHorizontal />}>
          <ul className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
            {e.commits.map((c) => (
              <li key={c.sha} className="px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  {c.url ? (
                    <SmartLink href={c.url} className="shrink-0 font-mono text-accent-300 hover:underline">
                      {shortSha(c.sha)}
                    </SmartLink>
                  ) : (
                    <span className="shrink-0 font-mono text-zinc-400">{shortSha(c.sha)}</span>
                  )}
                  <span className="min-w-0 truncate text-zinc-200">{c.message.split('\n')[0]}</span>
                  <span className="ml-auto shrink-0 text-zinc-500">
                    {c.author}
                    {c.at && (
                      <>
                        {c.author ? ' · ' : ''}
                        <RelativeTime value={c.at} />
                      </>
                    )}
                  </span>
                </div>
                {c.files.length > 0 && <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{c.files.join(', ')}</div>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {e.traces.length > 0 && (
        <Section title="Traces" icon={<Waypoints />}>
          <div className="flex flex-wrap gap-2">
            {e.traces.map((t) => (
              <SmartLink key={t.traceId} href={t.url} className="inline-flex items-center gap-1 rounded-md border border-zinc-800 px-2 py-1 font-mono text-xs text-zinc-300 hover:border-zinc-700 hover:text-zinc-50">
                {t.traceId.slice(0, 16)}
                <ArrowUpRight className="size-3 text-zinc-500" />
              </SmartLink>
            ))}
          </div>
        </Section>
      )}

      {e.logs.length > 0 && (
        <Section title="Logs">
          <div className="max-h-72 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/70 py-1 font-mono text-xs">
            {e.logs.map((l, i) => (
              <div key={i} className="flex gap-3 px-3 py-0.5 hover:bg-zinc-900/60">
                <span className="shrink-0 text-zinc-600" title={formatDateTime(l.at, { second: '2-digit' })}>
                  {formatDateTime(l.at, { second: '2-digit', year: undefined, month: undefined, day: undefined })}
                </span>
                {l.level && (
                  <span className={clsx('w-12 shrink-0 uppercase', /err|fatal|crit/i.test(l.level) ? 'text-rose-400' : /warn/i.test(l.level) ? 'text-amber-400' : 'text-zinc-500')}>
                    {l.level}
                  </span>
                )}
                <span className="min-w-0 break-words whitespace-pre-wrap text-zinc-300">{l.message}</span>
              </div>
            ))}
          </div>
        </Section>
      )}

      {e.error?.stack && <CodeBlock code={e.error.stack} label="Raw stack trace" />}
    </div>
  );
}
