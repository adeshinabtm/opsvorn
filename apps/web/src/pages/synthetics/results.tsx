// Result views of a synthetic run, shared by the run page and the editors' test runs: steps with
// screenshots and locator health, the network waterfall, console, Web Vitals and a screenshot lightbox.
import { PROTOCOL_LABELS, type ConsoleEntry, type DeviceId, type NetworkEntry, type PageVitals, type SyntheticStepResult, type VisualStepResult } from '@shared/synthetics';
import { MOBILE_LOCATOR_LABELS } from '@shared/mobiletest';
import { clsx } from 'clsx';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleCheckBig,
  CircleMinus,
  CircleX,
  Image as ImageIcon,
  Info,
  KeyRound,
  Repeat,
  ScanSearch,
  TriangleAlert,
  Waypoints,
  X,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { CopyButton } from '../../components/data';
import { SegmentedControl, Toggle } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useEscapeLayer } from '../../lib/escape';
import { formatBytes, formatMs, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { AssertionResults, TimingBar } from '../monitors/parts';
import { artifactUrl, baselineUrl, syntheticsApi } from './api';
import { deviceLabel } from './common';

// ------------------------------------------------------------------ screenshots

export interface Shot {
  src: string;
  title: string;
  caption?: string;
}

/** Full-screen screenshot viewer with arrow-key navigation. */
export function Lightbox({ shots, index, onIndex, onClose }: { shots: Shot[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' && index < shots.length - 1) onIndex(index + 1);
      if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [index, shots.length, onIndex]);
  useEscapeLayer(true, onClose);
  const shot = shots[index];
  if (!shot) return null;
  return createPortal(
    <div className="fixed inset-0 z-[60] flex flex-col bg-black/90 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Screenshot">
      <div className="flex items-center gap-3 px-5 py-3 text-sm text-zinc-200">
        <span className="tabular text-xs text-zinc-500">
          {index + 1} / {shots.length}
        </span>
        <span className="min-w-0 truncate font-medium">{shot.title}</span>
        {shot.caption && <span className="truncate text-xs text-zinc-500">{shot.caption}</span>}
        <a href={shot.src} target="_blank" rel="noreferrer" className="ml-auto text-xs text-zinc-400 hover:text-zinc-100">
          Open original
        </a>
        <button type="button" aria-label="Close" onClick={onClose} className="cursor-pointer rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
          <X className="size-5" />
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center px-14 pb-6" onClick={onClose}>
        <img src={shot.src} alt={shot.title} className="max-h-full max-w-full rounded-md object-contain shadow-2xl shadow-black" onClick={(e) => e.stopPropagation()} />
        {index > 0 && (
          <button
            type="button"
            aria-label="Previous screenshot"
            onClick={(e) => {
              e.stopPropagation();
              onIndex(index - 1);
            }}
            className="absolute left-3 cursor-pointer rounded-full bg-zinc-900/80 p-2 text-zinc-300 hover:text-zinc-50"
          >
            <ChevronLeft className="size-5" />
          </button>
        )}
        {index < shots.length - 1 && (
          <button
            type="button"
            aria-label="Next screenshot"
            onClick={(e) => {
              e.stopPropagation();
              onIndex(index + 1);
            }}
            className="absolute right-3 cursor-pointer rounded-full bg-zinc-900/80 p-2 text-zinc-300 hover:text-zinc-50"
          >
            <ChevronRight className="size-5" />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Thumb({
  name,
  src: url,
  alt,
  onOpen,
  onError,
  onLoad,
  natural,
  contain,
  className,
}: {
  name?: string;
  /** Image URL when the image is not an artifact. */
  src?: string;
  alt: string;
  onOpen?: () => void;
  onError?: () => void;
  onLoad?: (img: HTMLImageElement) => void;
  /** Keep the image's own aspect ratio (element screenshots) instead of cropping it to the box. */
  natural?: boolean;
  contain?: boolean;
  className?: string;
}) {
  const src = url ?? artifactUrl(name)!;
  return (
    <button
      type="button"
      onClick={onOpen}
      className={clsx(
        'group relative block shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-zinc-800 bg-zinc-950 transition-colors hover:border-zinc-600',
        className,
      )}
      title="View screenshot"
    >
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={onError}
        onLoad={onLoad ? (e) => onLoad(e.currentTarget) : undefined}
        className={natural ? 'mx-auto block h-auto max-h-72 w-auto max-w-full' : contain ? 'h-full w-full object-contain' : 'h-full w-full object-cover object-top'}
      />
    </button>
  );
}

// ------------------------------------------------------------------ steps

function StepStatusIcon({ s }: { s: SyntheticStepResult }) {
  if (s.status === 'passed') return <CircleCheck className="size-4 text-emerald-400" />;
  if (s.status === 'failed') return s.allowedFailure ? <TriangleAlert className="size-4 text-amber-400" /> : <CircleX className="size-4 text-rose-400" />;
  return <CircleMinus className="size-4 text-zinc-600" />;
}

const STRATEGY_LABEL: Record<string, string> = { ...MOBILE_LOCATOR_LABELS, role: 'role', label: 'label', placeholder: 'placeholder', text: 'text', testId: 'test id', css: 'CSS', xpath: 'XPath' };

function Kv({ data, masked }: { data: Record<string, string>; masked?: boolean }) {
  const entries = Object.entries(data);
  if (!entries.length) return <p className="text-xs text-zinc-600">None</p>;
  return (
    <dl className="grid grid-cols-[minmax(120px,max-content)_1fr] gap-x-4 gap-y-0.5 font-mono text-[11.5px]">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="truncate text-zinc-500">{k}</dt>
          <dd className={clsx('break-all', masked && v.startsWith('••') ? 'text-zinc-500' : 'text-zinc-300')}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <h5 className="text-[10.5px] font-semibold tracking-wider text-zinc-500 uppercase">{title}</h5>
        {aside}
      </div>
      {children}
    </div>
  );
}

function BodyBlock({ text, max = 'max-h-72' }: { text: string; max?: string }) {
  return (
    <div className="relative rounded-lg border border-zinc-800 bg-zinc-950">
      <pre className={clsx('overflow-auto p-3 pr-10 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-zinc-300', max)}>{text}</pre>
      <div className="absolute top-1.5 right-1.5">
        <CopyButton text={text} size="xs" />
      </div>
    </div>
  );
}

function prettyBody(body: string | undefined, headers: Record<string, string> | undefined): string {
  if (!body) return '';
  const type = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
  if (type.includes('json') || /^\s*[[{]/.test(body)) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* not JSON after all */
    }
  }
  return body;
}

/** Where the run that produced a step list lives, so its visual checks can be accepted as baselines. */
export interface BaselineTarget {
  runId: string;
  /** Device whose steps are shown, when the run covered several. */
  device?: DeviceId;
}

function StepDetail({ s, onShot, index, baseline, mobile }: { s: SyntheticStepResult; onShot?: () => void; index: number; baseline?: BaselineTarget; mobile?: boolean }) {
  return (
    <div className="space-y-3 pt-1 pb-1">
      {s.error && <p className="rounded-md border border-rose-500/25 bg-rose-500/5 px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap text-rose-200">{s.error}</p>}
      {s.locator && (
        <div className={clsx('flex items-start gap-2 rounded-md px-3 py-2 text-xs', s.locator.fragile ? 'border border-amber-500/25 bg-amber-500/5 text-amber-200' : 'bg-zinc-900/60 text-zinc-400')}>
          {s.locator.fragile ? <TriangleAlert className="mt-px size-3.5 shrink-0" /> : <ScanSearch className="mt-px size-3.5 shrink-0" />}
          <div className="min-w-0">
            <div>
              Found by <strong className="font-medium">{STRATEGY_LABEL[s.locator.strategy] ?? s.locator.strategy}</strong>{' '}
              <code className="font-mono break-all text-zinc-300">{s.locator.value}</code>
              {s.locator.tried.length > 1 && <span className="text-zinc-500"> after trying {s.locator.tried.slice(0, -1).map((t) => STRATEGY_LABEL[t] ?? t).join(', ')}</span>}
            </div>
            {s.locator.fragile && s.locator.reason && <div className="mt-0.5 text-amber-200/80">{s.locator.reason}. {mobile ? 'Add an accessibility ID or a stable resource ID to make this step resilient.' : 'Add a role, label or test id to make this step resilient.'}</div>}
          </div>
        </div>
      )}
      {s.visual && <VisualResult v={s.visual} index={index} target={baseline} />}
      {s.request && (
        <Section title="Request">
          <div className="font-mono text-xs break-all text-zinc-200">
            <span className="mr-2 font-semibold text-sky-300">{s.request.method}</span>
            {s.request.url}
          </div>
          {Object.keys(s.request.headers).length > 0 && <Kv data={s.request.headers} masked />}
          {s.request.body && <BodyBlock text={prettyBody(s.request.body, s.request.headers)} max="max-h-56" />}
        </Section>
      )}
      {s.protocol && (
        <Section
          title={`${PROTOCOL_LABELS[s.protocol.type]} check`}
          aside={
            s.protocol.up !== undefined && (
              <Badge tone={s.protocol.up ? 'emerald' : 'rose'} className="font-mono">
                {s.protocol.up ? 'up' : 'down'}
              </Badge>
            )
          }
        >
          <div className="font-mono text-xs break-all text-zinc-200">{s.protocol.target}</div>
          {s.protocol.message && <p className="text-xs text-zinc-400">{s.protocol.message}</p>}
          {s.protocol.result && <BodyBlock text={JSON.stringify(s.protocol.result, null, 2)} max="max-h-56" />}
        </Section>
      )}
      {s.response && (
        <Section title="Response" aside={<span className="text-[11px] text-zinc-500">{formatBytes(s.response.size)}</span>}>
          <div className="flex items-center gap-2">
            <Badge tone={s.response.statusCode < 400 ? 'emerald' : 'rose'} className="font-mono">
              {s.response.statusCode}
            </Badge>
          </div>
          {Object.keys(s.response.headers).length > 0 && <Kv data={s.response.headers} />}
          {s.response.body && <BodyBlock text={prettyBody(s.response.body, s.response.headers)} />}
        </Section>
      )}
      {s.timings && s.timings.total > 0 && (
        <Section title="Timing">
          <TimingBar timings={s.timings} />
        </Section>
      )}
      {s.assertions && s.assertions.length > 0 && (
        <Section title="Assertions">
          <AssertionResults results={s.assertions} />
        </Section>
      )}
      {s.extracted && Object.keys(s.extracted).length > 0 && (
        <Section title="Extracted variables">
          <Kv data={s.extracted} masked />
        </Section>
      )}
      {s.output && !s.visual && (
        <Section title="Output">
          <BodyBlock text={s.output} max="max-h-48" />
        </Section>
      )}
      {s.screenshot && onShot && (
        <Thumb name={s.screenshot} alt={s.name} onOpen={onShot} contain={mobile} className={mobile ? 'h-48 w-28' : 'h-40 w-64'} />
      )}
    </div>
  );
}

const pct = (n: number) => `${(n * 100).toFixed(2)}%`;

/** Baseline, this run and the difference of an assert_visual step, with "Accept as baseline". */
function VisualResult({ v, index, target }: { v: VisualStepResult; index: number; target?: BaselineTarget }) {
  const canAccept = useCan('responder') && Boolean(target && v.current && v.step !== undefined);
  const [open, setOpen] = useState<number | null>(null);
  const [baselineGone, setBaselineGone] = useState(false);
  // Element screenshots are often strips: stack wide ones, put the rest side by side.
  const [wide, setWide] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const accept = useAction(() => syntheticsApi.acceptBaseline(target!.runId, { step: index, ...(target?.device ? { device: target.device } : {}) }), {
    invalidate: [['synthetics'], ['monitor'], ['monitors']],
    success: 'Baseline accepted: later runs compare against this screenshot',
    onSuccess: () => setAccepted(true),
  });
  const failed = !v.newBaseline && v.ratio > v.threshold;
  const tiles: Array<Shot & { key: string; gone?: boolean }> = [];
  if (v.baseline) tiles.push({ key: 'baseline', src: baselineUrl(v.baseline)!, title: 'Baseline', gone: baselineGone });
  if (v.current) tiles.push({ key: 'current', src: artifactUrl(v.current)!, title: 'This run' });
  if (v.diff) tiles.push({ key: 'diff', src: artifactUrl(v.diff)!, title: 'Difference', caption: `${pct(v.ratio)} of the pixels changed · rose: changed · yellow: anti-aliasing (ignored)` });
  const shots = tiles.filter((t) => !t.gone);
  const device = v.device ? deviceLabel(v.device as DeviceId) : null;
  return (
    <div className={clsx('rounded-md border px-3 py-2.5 text-xs', failed ? 'border-rose-500/25 bg-rose-500/5' : v.newBaseline ? 'border-amber-500/25 bg-amber-500/5' : 'border-zinc-800 bg-zinc-900/50')}>
      <div className="flex flex-wrap items-center gap-2">
        <ImageIcon className={clsx('size-3.5', failed ? 'text-rose-300' : v.newBaseline ? 'text-amber-300' : 'text-zinc-400')} />
        <span className={clsx('min-w-0 flex-1', failed ? 'text-rose-200' : v.newBaseline ? 'text-amber-100' : 'text-zinc-300')}>
          {!v.newBaseline
            ? `${pct(v.ratio)} of the pixels changed (threshold ${pct(v.threshold)})`
            : !target
              ? 'No baseline yet. Save the test, run it, and accept the screenshot on the run page.'
              : v.current
                ? 'No baseline yet. Accept this screenshot and later runs compare against it.'
                : 'No baseline yet, and this run kept no screenshot: run the test from Opsvorn to capture one to accept.'}
          {device && <span className="text-zinc-500"> · {device}</span>}
        </span>
        {canAccept &&
          (accepted ? (
            <span className="inline-flex items-center gap-1 text-emerald-300">
              <CircleCheckBig className="size-3.5" /> Accepted as baseline
            </span>
          ) : (
            <Button size="xs" variant={v.newBaseline || failed ? 'primary' : 'secondary'} loading={accept.isPending} onClick={() => accept.mutate()}>
              {v.newBaseline ? 'Accept as baseline' : 'Accept as new baseline'}
            </Button>
          ))}
      </div>
      {tiles.length > 0 && (
        <div className={clsx('mt-2.5 grid gap-3', wide ? 'grid-cols-1' : 'grid-cols-2 sm:grid-cols-3')}>
          {tiles.map((t) => (
            <div key={t.key} className="min-w-0 space-y-1">
              {t.gone ? (
                <div className="flex h-28 w-full items-center justify-center rounded-md border border-dashed border-zinc-800 px-3 text-center text-[11px] text-zinc-500">
                  Replaced by a newer baseline
                </div>
              ) : (
                <Thumb
                  src={t.src}
                  alt={t.title}
                  natural
                  className="w-full"
                  onOpen={() => setOpen(shots.findIndex((x) => x.key === t.key))}
                  onError={t.key === 'baseline' ? () => setBaselineGone(true) : undefined}
                  onLoad={(img) => img.naturalWidth > img.naturalHeight * 3 && setWide(true)}
                />
              )}
              <div className="text-[10.5px] text-zinc-500">{t.title}</div>
            </div>
          ))}
        </div>
      )}
      {open !== null && <Lightbox shots={shots} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** Ordered steps of a run with status, timing, locator health and expandable detail. */
export function StepList({
  steps,
  onShot,
  previous,
  baseline,
  mobile,
}: {
  steps: SyntheticStepResult[];
  /** Opens the lightbox at the step's screenshot. */
  onShot?: (stepIndex: number) => void;
  /** Durations of the last passing run, to show regressions. */
  previous?: SyntheticStepResult[];
  /** The saved run the steps belong to: visual checks offer "Accept as baseline". */
  baseline?: BaselineTarget;
  mobile?: boolean;
}) {
  const [open, setOpen] = useState<Set<number>>(() => new Set(steps.flatMap((s, i) => (s.status === 'failed' || s.visual?.newBaseline ? [i] : []))));
  const toggle = (i: number) => setOpen((prev) => (prev.has(i) ? new Set([...prev].filter((x) => x !== i)) : new Set([...prev, i])));
  if (!steps.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">No steps ran.</p>;
  return (
    <ol className="divide-y divide-zinc-800/60">
      {steps.map((s, i) => {
        const expanded = open.has(i);
        const before = previous?.[i];
        const slower = before && before.name === s.name && s.status === 'passed' && before.durationMs > 50 && s.durationMs > before.durationMs * 1.5 && s.durationMs - before.durationMs > 300;
        return (
          <li key={i} className={clsx(s.status === 'failed' && !s.allowedFailure && 'bg-rose-500/[0.03]')}>
            <div className="flex items-start gap-3 px-4 py-2.5">
              <button type="button" onClick={() => toggle(i)} className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left" aria-expanded={expanded}>
                <span className="mt-0.5">
                  <StepStatusIcon s={s} />
                </span>
                <span className="tabular mt-px w-5 shrink-0 text-right text-xs text-zinc-600">{i + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={clsx('text-[13px]', s.status === 'skipped' ? 'text-zinc-500' : 'text-zinc-100')}>{s.name}</span>
                    {s.subtest && (
                      <Badge tone="slate" icon={<Waypoints />}>
                        {s.subtest}
                      </Badge>
                    )}
                    {s.statusCode !== undefined && (
                      <Badge tone={s.statusCode < 400 ? 'emerald' : 'rose'} className="font-mono">
                        {s.statusCode}
                      </Badge>
                    )}
                    {s.protocol && (
                      <Badge tone="slate" className="font-mono" title={s.protocol.message}>
                        {PROTOCOL_LABELS[s.protocol.type]}
                        {s.protocol.up !== undefined && ` ${s.protocol.up ? 'up' : 'down'}`}
                      </Badge>
                    )}
                    {s.locator?.fragile && (
                      <Badge tone="amber" icon={<TriangleAlert />} title={s.locator.reason}>
                        Fragile locator
                      </Badge>
                    )}
                    {s.allowedFailure && <Badge tone="amber">Non-critical failure</Badge>}
                    {(s.attempts ?? 1) > 1 && (
                      <Badge tone="violet" icon={<Repeat />}>
                        {s.status === 'passed' ? `Passed on attempt ${s.attempts}` : pluralize(s.attempts ?? 0, 'attempt')}
                      </Badge>
                    )}
                    {s.visual &&
                      (s.visual.newBaseline ? (
                        <Badge tone="amber" icon={<ImageIcon />}>
                          No baseline yet
                        </Badge>
                      ) : (
                        <Badge tone={s.visual.ratio > s.visual.threshold ? 'rose' : 'emerald'} icon={<ImageIcon />}>
                          {pct(s.visual.ratio)} changed
                        </Badge>
                      ))}
                    {s.extracted && Object.keys(s.extracted).length > 0 && (
                      <Badge tone="slate" icon={<KeyRound />}>
                        {Object.keys(s.extracted).join(', ')}
                      </Badge>
                    )}
                  </span>
                  {s.url && !expanded && <span className="mt-0.5 block truncate font-mono text-[11px] text-zinc-500">{s.url}</span>}
                  {s.error && !expanded && <span className="mt-0.5 block truncate text-xs text-rose-300">{s.error}</span>}
                </span>
              </button>
              <div className="flex shrink-0 items-start gap-3">
                {s.traceIds && s.traceIds.length > 0 && (
                  <Link to={`/apm/traces/${s.traceIds[0]}`} className="mt-0.5 text-[11px] text-accent-300 hover:text-accent-200" title={`${s.traceIds.length} backend trace${s.traceIds.length === 1 ? '' : 's'}`}>
                    Trace{s.traceIds.length > 1 ? `s (${s.traceIds.length})` : ''}
                  </Link>
                )}
                <span className={clsx('tabular mt-px w-16 text-right text-xs', slower ? 'text-amber-300' : 'text-zinc-400')} title={slower ? `Was ${formatMs(before!.durationMs)} in the last passing run` : undefined}>
                  {s.status === 'skipped' ? '—' : formatMs(s.durationMs)}
                </span>
                {s.screenshot ? (
                  <Thumb name={s.screenshot} alt={s.name} onOpen={() => onShot?.(i)} contain={mobile} className={mobile ? 'h-12 w-8' : 'h-10 w-16'} />
                ) : (
                  <span className="h-10 w-16" />
                )}
                <button type="button" onClick={() => toggle(i)} aria-label={expanded ? 'Collapse step' : 'Expand step'} className="mt-0.5 cursor-pointer text-zinc-500 hover:text-zinc-200">
                  <ChevronDown className={clsx('size-4 transition-transform', !expanded && '-rotate-90')} />
                </button>
              </div>
            </div>
            {expanded && (
              <div className="pr-4 pb-3 pl-[4.25rem]">
                <StepDetail s={s} index={i} baseline={baseline} mobile={mobile} onShot={s.screenshot ? () => onShot?.(i) : undefined} />
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

// ------------------------------------------------------------------ network waterfall

const RESOURCE_GROUPS: Array<{ value: string; label: string; match: (t: string) => boolean }> = [
  { value: 'all', label: 'All', match: () => true },
  { value: 'document', label: 'Doc', match: (t) => t === 'document' },
  { value: 'fetch', label: 'XHR/Fetch', match: (t) => t === 'fetch' || t === 'xhr' },
  { value: 'script', label: 'JS', match: (t) => t === 'script' },
  { value: 'stylesheet', label: 'CSS', match: (t) => t === 'stylesheet' },
  { value: 'image', label: 'Img', match: (t) => t === 'image' },
  { value: 'other', label: 'Other', match: (t) => !['document', 'fetch', 'xhr', 'script', 'stylesheet', 'image'].includes(t) },
];

const TYPE_COLOR: Record<string, string> = {
  document: 'bg-sky-500',
  fetch: 'bg-violet-500',
  xhr: 'bg-violet-500',
  script: 'bg-amber-400',
  stylesheet: 'bg-fuchsia-500',
  image: 'bg-emerald-500',
  font: 'bg-teal-400',
};

function splitUrl(url: string): { host: string; path: string } {
  try {
    const u = new URL(url);
    return { host: u.host, path: `${u.pathname}${u.search}` || '/' };
  } catch {
    return { host: '', path: url };
  }
}

/** HAR-like waterfall of the run's requests. */
export function Waterfall({ entries, stepNames }: { entries: NetworkEntry[]; stepNames?: string[] }) {
  const [group, setGroup] = useState('all');
  const [failedOnly, setFailedOnly] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const match = RESOURCE_GROUPS.find((g) => g.value === group)!.match;
  const rows = useMemo(
    () => entries.map((e, i) => ({ e, i })).filter(({ e }) => match(e.resourceType) && (!failedOnly || e.status === 0 || e.status >= 400)),
    [entries, match, failedOnly],
  );
  const end = Math.max(1, ...entries.map((e) => e.startMs + e.durationMs));
  const failed = entries.filter((e) => e.status === 0 || e.status >= 400).length;
  const bytes = entries.reduce((a, e) => a + (e.size ?? 0), 0);
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  if (!entries.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">No requests were recorded.</p>;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        <SegmentedControl size="sm" value={group} onChange={setGroup} options={RESOURCE_GROUPS.map((g) => ({ value: g.value, label: g.label }))} />
        <Toggle size="sm" checked={failedOnly} onChange={setFailedOnly} label={`Failed (${failed})`} />
        <span className="tabular ml-auto text-[11px] text-zinc-500">
          {pluralize(entries.length, 'request')} · {formatBytes(bytes)} · {formatMs(end)}
        </span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_56px_64px_minmax(160px,38%)] items-center gap-x-3 border-b border-zinc-800/70 px-4 py-1.5 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">
        <span>Request</span>
        <span className="text-right">Status</span>
        <span className="text-right">Size</span>
        <span className="relative h-3">
          {ticks.map((t) => (
            <span key={t} className="tabular absolute -translate-x-1/2 normal-case first:translate-x-0 last:-translate-x-full" style={{ left: `${t * 100}%` }}>
              {formatMs(end * t)}
            </span>
          ))}
        </span>
      </div>
      <ul className="max-h-[480px] overflow-y-auto">
        {rows.map(({ e, i }) => {
          const { host, path } = splitUrl(e.url);
          const bad = e.status === 0 || e.status >= 400;
          return (
            <li key={i}>
              <button
                type="button"
                onClick={() => setSelected(selected === i ? null : i)}
                className={clsx('grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_56px_64px_minmax(160px,38%)] items-center gap-x-3 px-4 py-1 text-left text-xs hover:bg-zinc-800/30', selected === i && 'bg-zinc-800/40')}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className={clsx('size-2 shrink-0 rounded-sm', TYPE_COLOR[e.resourceType] ?? 'bg-zinc-500')} title={e.resourceType} />
                  <span className="shrink-0 font-mono text-[10.5px] text-zinc-500">{e.method}</span>
                  <span className={clsx('truncate font-mono text-[11.5px]', bad ? 'text-rose-300' : 'text-zinc-300')} title={e.url}>
                    {path}
                  </span>
                  <span className="hidden truncate text-[10.5px] text-zinc-600 lg:inline">{host}</span>
                  {e.traceId && <Waypoints className="size-3 shrink-0 text-accent-300" aria-label="Traced" />}
                </span>
                <span className={clsx('tabular text-right font-mono text-[11px]', bad ? 'text-rose-300' : 'text-zinc-400')}>{e.status || 'ERR'}</span>
                <span className="tabular text-right text-[11px] text-zinc-500">{e.size ? formatBytes(e.size) : '—'}</span>
                <span className="relative h-3">
                  <span
                    className={clsx('absolute top-0.5 h-2 min-w-[2px] rounded-sm', bad ? 'bg-rose-500' : (TYPE_COLOR[e.resourceType] ?? 'bg-zinc-500'))}
                    style={{ left: `${(e.startMs / end) * 100}%`, width: `${Math.max((e.durationMs / end) * 100, 0.3)}%` }}
                    title={`${formatMs(e.startMs)} → ${formatMs(e.startMs + e.durationMs)} (${formatMs(e.durationMs)})`}
                  />
                </span>
              </button>
              {selected === i && (
                <div className="space-y-2 border-y border-zinc-800/60 bg-zinc-950/50 px-4 py-3 text-xs">
                  <div className="font-mono break-all text-zinc-300">{e.url}</div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-zinc-400">
                    <span>Type: {e.resourceType}</span>
                    <span>Started at {formatMs(e.startMs)}</span>
                    <span>Duration {formatMs(e.durationMs)}</span>
                    {e.step !== undefined && <span>During step {e.step + 1}{stepNames?.[e.step] ? `: ${stepNames[e.step]}` : ''}</span>}
                    {e.failure && <span className="text-rose-300">{e.failure}</span>}
                  </div>
                  {e.timing && (
                    <TimingBar
                      timings={{ dns: e.timing.dns, connect: e.timing.connect, tls: e.timing.tls, ttfb: e.timing.wait, download: e.timing.receive, total: e.durationMs }}
                    />
                  )}
                  {e.traceId && (
                    <Link to={`/apm/traces/${e.traceId}`} className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
                      <Waypoints className="size-3.5" /> Backend trace {e.traceId.slice(0, 12)}…
                    </Link>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------ console

const LEVEL_STYLE: Record<ConsoleEntry['level'], { icon: ReactNode; cls: string }> = {
  error: { icon: <CircleX className="size-3.5 text-rose-400" />, cls: 'bg-rose-500/[0.04] text-rose-200' },
  warning: { icon: <TriangleAlert className="size-3.5 text-amber-400" />, cls: 'bg-amber-500/[0.03] text-amber-200' },
  info: { icon: <Info className="size-3.5 text-sky-400" />, cls: 'text-zinc-300' },
  log: { icon: <span className="size-3.5" />, cls: 'text-zinc-300' },
  debug: { icon: <span className="size-3.5" />, cls: 'text-zinc-500' },
};

export function ConsoleList({ entries }: { entries: ConsoleEntry[] }) {
  if (!entries.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">The page logged nothing to the console.</p>;
  return (
    <ul className="max-h-[420px] divide-y divide-zinc-800/50 overflow-y-auto font-mono text-[11.5px]">
      {entries.map((c, i) => (
        <li key={i} className={clsx('flex items-start gap-2 px-4 py-1.5', LEVEL_STYLE[c.level]?.cls)}>
          <span className="mt-px shrink-0">{LEVEL_STYLE[c.level]?.icon}</span>
          <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{c.text}</span>
          <span className="tabular shrink-0 text-[10.5px] text-zinc-600">{c.step !== undefined ? `step ${c.step + 1} · ` : ''}{formatMs(c.atMs)}</span>
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------------------ Web Vitals

type VitalKey = 'ttfb' | 'fcp' | 'lcp' | 'cls' | 'inp' | 'tbt' | 'load';
const VITALS: Array<{ key: VitalKey; label: string; good: number; poor: number; title: string }> = [
  { key: 'ttfb', label: 'TTFB', good: 800, poor: 1800, title: 'Time to first byte' },
  { key: 'fcp', label: 'FCP', good: 1800, poor: 3000, title: 'First contentful paint' },
  { key: 'lcp', label: 'LCP', good: 2500, poor: 4000, title: 'Largest contentful paint' },
  { key: 'cls', label: 'CLS', good: 0.1, poor: 0.25, title: 'Cumulative layout shift' },
  { key: 'inp', label: 'INP', good: 200, poor: 500, title: 'Interaction to next paint' },
  { key: 'tbt', label: 'TBT', good: 200, poor: 600, title: 'Total blocking time' },
  { key: 'load', label: 'Load', good: 3000, poor: 6000, title: 'Load event' },
];

function vitalTone(v: number, good: number, poor: number) {
  return v <= good ? 'text-emerald-300' : v <= poor ? 'text-amber-300' : 'text-rose-300';
}

export function VitalsTable({ pages }: { pages: PageVitals[] }) {
  if (!pages.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">No page loads were measured.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-zinc-800/70 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">
            <th className="px-4 py-2 text-left font-medium">Page</th>
            {VITALS.map((v) => (
              <th key={v.key} className="px-3 py-2 text-right font-medium" title={`${v.title}: good ≤ ${v.key === 'cls' ? v.good : formatMs(v.good)}`}>
                {v.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pages.map((p, i) => (
            <tr key={i} className="border-b border-zinc-800/50 last:border-b-0">
              <td className="max-w-80 px-4 py-2">
                <div className="truncate font-mono text-[11.5px] text-zinc-300" title={p.url}>
                  {splitUrl(p.url).path}
                </div>
                <div className="truncate text-[10.5px] text-zinc-600">
                  {splitUrl(p.url).host}
                  {p.step !== undefined ? ` · step ${p.step + 1}` : ''}
                </div>
              </td>
              {VITALS.map((v) => {
                const value = p[v.key];
                return (
                  <td key={v.key} className={clsx('tabular px-3 py-2 text-right', value === undefined ? 'text-zinc-600' : vitalTone(value, v.good, v.poor))}>
                    {value === undefined ? '—' : v.key === 'cls' ? value.toFixed(3) : formatMs(value)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------ logs

export function RunLogs({ logs, startedAt }: { logs: Array<{ at: number; level: string; message: string }>; startedAt?: string | null }) {
  const t0 = startedAt ? new Date(startedAt).getTime() : (logs[0]?.at ?? 0);
  if (!logs.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">No log lines yet.</p>;
  return (
    <ul className="max-h-[360px] overflow-y-auto bg-zinc-950/40 py-1 font-mono text-[11.5px]">
      {logs.map((l, i) => (
        <li key={i} className="flex gap-3 px-4 py-0.5">
          <span className="tabular w-14 shrink-0 text-right text-zinc-600">+{formatMs(Math.max(0, l.at - t0))}</span>
          <span className={clsx('min-w-0 break-words', l.level === 'error' ? 'text-rose-300' : l.level === 'warn' ? 'text-amber-300' : 'text-zinc-300')}>{l.message}</span>
        </li>
      ))}
    </ul>
  );
}
