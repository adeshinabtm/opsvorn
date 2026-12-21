import { clsx } from 'clsx';
import { CircleCheck, CircleMinus, CircleX, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { formatDateTime, formatMs } from '../../lib/format';
import type { AssertionResult, CheckDetails, ResultStatus, StepResult, Timings } from '../../lib/types';
import { CodeBlock, CopyField, DescriptionList } from '../../components/data';
import { Badge } from '../../components/ui';

const TIMING_SEGMENTS: Array<{ key: keyof Timings; label: string; color: string }> = [
  { key: 'dns', label: 'DNS', color: 'bg-sky-500' },
  { key: 'connect', label: 'Connect', color: 'bg-violet-500' },
  { key: 'tls', label: 'TLS', color: 'bg-fuchsia-500' },
  { key: 'ttfb', label: 'Waiting (TTFB)', color: 'bg-amber-400' },
  { key: 'download', label: 'Download', color: 'bg-emerald-500' },
];

/** Waterfall of request phases. */
export function TimingBar({ timings }: { timings: Timings }) {
  const parts = TIMING_SEGMENTS.map((s) => ({ ...s, value: Number(timings[s.key] ?? 0) })).filter((s) => s.value > 0);
  const total = Math.max(timings.total || 0, parts.reduce((a, p) => a + p.value, 0), 1);
  if (!parts.length) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex h-2 overflow-hidden rounded-full bg-zinc-800">
        {parts.map((p) => (
          <div key={p.key} className={p.color} style={{ width: `${(p.value / total) * 100}%` }} title={`${p.label}: ${formatMs(p.value)}`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-400">
        {parts.map((p) => (
          <span key={p.key} className="flex items-center gap-1.5">
            <span className={clsx('size-2 rounded-sm', p.color)} />
            {p.label}
            <span className="tabular text-zinc-200">{formatMs(p.value)}</span>
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          Total <span className="tabular text-zinc-200">{formatMs(timings.total)}</span>
        </span>
      </div>
    </div>
  );
}

function fmtActual(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') return v.length > 120 ? `${v.slice(0, 120)}…` : v;
  const s = JSON.stringify(v);
  return s && s.length > 120 ? `${s.slice(0, 120)}…` : String(s);
}

export function AssertionResults({ results }: { results: AssertionResult[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {results.map((r, i) => (
        <li key={i} className="flex items-start gap-2 text-xs">
          {r.passed ? <CircleCheck className="mt-px size-3.5 shrink-0 text-emerald-400" /> : <CircleX className="mt-px size-3.5 shrink-0 text-rose-400" />}
          <div className="min-w-0">
            <span className={r.passed ? 'text-zinc-300' : 'text-rose-200'}>{r.message}</span>
            {!r.passed && r.actual !== undefined && <span className="ml-1.5 font-mono text-[11px] text-zinc-500">actual: {fmtActual(r.actual)}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}

function StepIcon({ status }: { status: StepResult['status'] }) {
  if (status === 'passed') return <CircleCheck className="size-4 text-emerald-400" />;
  if (status === 'failed') return <CircleX className="size-4 text-rose-400" />;
  return <CircleMinus className="size-4 text-zinc-600" />;
}

export function StepResults({ steps }: { steps: StepResult[] }) {
  return (
    <ol className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800 bg-zinc-950/30">
      {steps.map((s, i) => (
        <li key={i} className="flex flex-col gap-1.5 px-3 py-2">
          <div className="flex items-center gap-2 text-[13px]">
            <StepIcon status={s.status} />
            <span className="tabular w-5 text-xs text-zinc-600">{i + 1}.</span>
            <span className={clsx('min-w-0 flex-1 truncate', s.status === 'skipped' ? 'text-zinc-500' : 'text-zinc-200')}>{s.name}</span>
            {s.statusCode !== undefined && (
              <Badge tone={s.statusCode < 400 ? 'emerald' : 'rose'} className="font-mono">
                {s.statusCode}
              </Badge>
            )}
            <span className="tabular text-xs text-zinc-500">{s.status === 'skipped' ? 'skipped' : formatMs(s.durationMs)}</span>
          </div>
          {s.url && <div className="truncate pl-11 font-mono text-[11px] text-zinc-500">{s.url}</div>}
          {s.error && <div className="pl-11 text-xs break-words text-rose-300">{s.error}</div>}
          {s.assertions && s.assertions.length > 0 && (
            <div className="pl-11">
              <AssertionResults results={s.assertions} />
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

function Block({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h4 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">{title}</h4>
        {aside}
      </div>
      {children}
    </div>
  );
}

/** Full breakdown of one check execution (test run or stored result). */
export function CheckDetailsView({
  status,
  latencyMs,
  message,
  details,
  screenshot,
  compactHeader,
}: {
  status: ResultStatus;
  latencyMs: number;
  message: string;
  details?: CheckDetails | null;
  screenshot?: string | null;
  compactHeader?: boolean;
}) {
  const [showHeaders, setShowHeaders] = useState(false);
  const d = details ?? {};
  const up = status === 'up';
  return (
    <div className="flex flex-col gap-5">
      {!compactHeader && (
        <div className={clsx('flex items-start gap-3 rounded-lg border p-3', up ? 'border-emerald-500/25 bg-emerald-500/[0.06]' : 'border-rose-500/25 bg-rose-500/[0.06]')}>
          {up ? <CircleCheck className="mt-0.5 size-5 shrink-0 text-emerald-400" /> : <CircleX className="mt-0.5 size-5 shrink-0 text-rose-400" />}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={clsx('text-sm font-semibold', up ? 'text-emerald-200' : 'text-rose-200')}>{up ? 'Check passed' : 'Check failed'}</span>
              <span className="tabular text-xs text-zinc-400">{formatMs(latencyMs)}</span>
              {d.statusCode !== undefined && (
                <Badge tone={d.statusCode < 400 ? 'emerald' : 'rose'} className="font-mono">
                  HTTP {d.statusCode}
                </Badge>
              )}
            </div>
            <p className="mt-1 text-xs break-words text-zinc-300">{message}</p>
          </div>
        </div>
      )}

      {d.timings && (
        <Block title="Timing">
          <TimingBar timings={d.timings} />
        </Block>
      )}

      {d.assertions && d.assertions.length > 0 && (
        <Block title={`Assertions · ${d.assertions.filter((a) => a.passed).length}/${d.assertions.length} passed`}>
          <AssertionResults results={d.assertions} />
        </Block>
      )}

      {d.steps && d.steps.length > 0 && (
        <Block title="Steps">
          <StepResults steps={d.steps} />
        </Block>
      )}

      {d.cert && (
        <Block title="Certificate">
          <div className="flex items-center gap-2 text-xs">
            {d.cert.authorized === false ? (
              <>
                <ShieldAlert className="size-4 text-rose-400" />
                <span className="text-rose-300">Not trusted{d.cert.authorizationError ? `: ${d.cert.authorizationError}` : ''}</span>
              </>
            ) : (
              <>
                <ShieldCheck className="size-4 text-emerald-400" />
                <span className="text-zinc-300">Trusted certificate</span>
              </>
            )}
          </div>
          <DescriptionList
            className="text-xs"
            items={[
              d.cert.subject ? ['Subject', d.cert.subject] : null,
              d.cert.issuer ? ['Issuer', d.cert.issuer] : null,
              d.cert.validFrom ? ['Valid from', formatDateTime(d.cert.validFrom, { year: 'numeric' })] : null,
              d.cert.validTo ? ['Expires', formatDateTime(d.cert.validTo, { year: 'numeric' })] : null,
              d.cert.daysRemaining !== undefined
                ? [
                    'Days remaining',
                    <span key="d" className={clsx('tabular font-medium', d.cert.daysRemaining < 7 ? 'text-rose-300' : d.cert.daysRemaining < 21 ? 'text-amber-300' : 'text-emerald-300')}>
                      {d.cert.daysRemaining}
                    </span>,
                  ]
                : null,
            ]}
          />
        </Block>
      )}

      {d.facts && d.facts.length > 0 && (
        <Block title="Details">
          <DescriptionList className="text-xs" items={d.facts.map((f) => [f.label, <span key={f.label} className="font-mono break-all">{f.value}</span>] as [string, ReactNode])} />
        </Block>
      )}

      {d.records && (
        <Block title="DNS answer">
          {d.records.length ? (
            <div className="flex flex-col gap-1">
              {d.records.map((r, i) => (
                <code key={i} className="rounded bg-zinc-950/70 px-2 py-1 font-mono text-xs text-zinc-300">
                  {r}
                </code>
              ))}
            </div>
          ) : (
            <span className="text-xs text-zinc-500">No records returned</span>
          )}
        </Block>
      )}

      {d.packetLoss !== undefined && (
        <Block title="Packet loss">
          <span className={clsx('tabular text-sm font-medium', d.packetLoss > 0 ? 'text-amber-300' : 'text-emerald-300')}>{d.packetLoss}%</span>
        </Block>
      )}

      {d.vitals && Object.keys(d.vitals).length > 0 && (
        <Block title="Web vitals">
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
            {(
              [
                ['TTFB', d.vitals.ttfb, 'ms'],
                ['FCP', d.vitals.fcp, 'ms'],
                ['LCP', d.vitals.lcp, 'ms'],
                ['CLS', d.vitals.cls, ''],
                ['DOM ready', d.vitals.domContentLoaded, 'ms'],
                ['Load', d.vitals.load, 'ms'],
              ] as const
            ).map(([label, v, unit]) => (
              <div key={label} className="rounded-md border border-zinc-800 bg-zinc-950/40 px-2 py-1.5">
                <div className="text-[10px] text-zinc-500">{label}</div>
                <div className="tabular text-xs font-medium text-zinc-200">{v === undefined || v === null ? '—' : unit ? formatMs(v) : v.toFixed(3)}</div>
              </div>
            ))}
          </div>
        </Block>
      )}

      {d.consoleErrors && d.consoleErrors.length > 0 && (
        <Block title={`Console errors · ${d.consoleErrors.length}`}>
          <CodeBlock code={d.consoleErrors.join('\n')} wrap />
        </Block>
      )}
      {d.failedRequests && d.failedRequests.length > 0 && (
        <Block title={`Failed requests · ${d.failedRequests.length}`}>
          <CodeBlock code={d.failedRequests.join('\n')} wrap />
        </Block>
      )}

      {screenshot && (
        <Block title="Screenshot">
          {screenshot.startsWith('data:') ? (
            <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
              <img src={screenshot} alt="Check screenshot" className="w-full" />
            </div>
          ) : (
            <a href={screenshot} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
              <img src={screenshot} alt="Check screenshot" className="w-full" loading="lazy" />
            </a>
          )}
        </Block>
      )}

      {d.url && !d.steps && (
        <Block title="Final URL">
          <CopyField value={d.url} />
        </Block>
      )}

      {d.headers && Object.keys(d.headers).length > 0 && (
        <Block
          title="Response headers"
          aside={
            <button type="button" className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200" onClick={() => setShowHeaders((s) => !s)}>
              {showHeaders ? 'Hide' : `Show ${Object.keys(d.headers).length}`}
            </button>
          }
        >
          {showHeaders && <CodeBlock code={Object.entries(d.headers).map(([k, v]) => `${k}: ${v}`).join('\n')} wrap />}
        </Block>
      )}

      {d.transcript && d.transcript.length > 0 && (
        <Block title="Transcript">
          <CodeBlock code={d.transcript.join('\n')} wrap className="max-h-64 overflow-y-auto" />
        </Block>
      )}

      {d.bodySnippet && (
        <Block title={d.facts?.length && d.statusCode === undefined ? 'Result document' : 'Response body (snippet)'}>
          <CodeBlock code={d.bodySnippet} wrap className="max-h-64 overflow-y-auto" />
        </Block>
      )}
    </div>
  );
}

/** Push URL and copy-paste examples for heartbeat monitors. */
export function HeartbeatInstructions({ pushUrl }: { pushUrl: string }) {
  const token = pushUrl.split('/').pop() ?? '';
  const origin = (() => {
    try {
      return new URL(pushUrl).origin;
    } catch {
      return window.location.origin;
    }
  })();
  return (
    <div className="flex flex-col gap-3">
      <div>
        <div className="mb-1.5 text-xs font-medium text-zinc-300">Push URL</div>
        <CopyField value={pushUrl} />
        <p className="mt-1.5 text-xs text-zinc-500">Send a GET or POST request to this URL whenever your job succeeds. Opsvorn alerts when a ping is late.</p>
      </div>
      <CodeBlock label="Ping on success" code={`curl -fsS -m 10 --retry 3 ${pushUrl}`} />
      <CodeBlock label="Crontab" code={`*/5 * * * * /usr/local/bin/backup.sh && curl -fsS -m 10 --retry 3 ${pushUrl} > /dev/null`} />
      <CodeBlock
        label="Report start, failure and duration"
        code={`curl -fsS ${pushUrl}/start\n# … run the job …\ncurl -fsS "${pushUrl}?msg=backup%20done&ms=5230"   # success\ncurl -fsS "${pushUrl}/fail?msg=disk%20full"         # failure`}
      />
      <CodeBlock label="Uptime Kuma compatible push" code={`curl -fsS "${origin}/api/push/${token}?status=up&msg=OK&ping="`} />
    </div>
  );
}
