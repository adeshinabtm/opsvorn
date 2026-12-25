import { keepPreviousData, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { CircleAlert, CircleCheck, Download, FileCode2, Globe, ListChecks, TriangleAlert, Upload } from 'lucide-react';
import { forwardRef, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { EXECUTOR_META, MAX_SCRIPT_VUS, maxVusOf, type K6Analysis, type K6Issue, type LoadTestConfig, type Scenario } from '@shared/loadtest';
import { Badge, Button, Spinner } from '../../components/ui';
import { useDebounced } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { downloadText } from '../monitors/util';
import { loadApi } from './api';

/** What a new script test starts with: a small, valid k6 script that reads the test's base URL. */
export const STARTER_SCRIPT = `// Runs as is in Opsvorn and in the k6 CLI (k6 run -e BASE_URL=… script.js).
import http from 'k6/http';
import { check, group, sleep } from 'k6';

export const options = {
  scenarios: {
    shoppers: {
      executor: 'ramping-vus',
      stages: [
        { duration: '30s', target: 10 },
        { duration: '1m', target: 10 },
        { duration: '15s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
    checks: ['rate>0.99'],
  },
};

const BASE_URL = __ENV.BASE_URL;

export default function () {
  group('Home page', () => {
    const res = http.get(\`\${BASE_URL}/\`);
    check(res, { 'status is 200': (r) => r.status === 200 });
  });
  sleep(1);
}
`;

const LINE = 20;
const PAD = 10;
const INDENT = '  ';

/**
 * Reads the script on the server as it changes (debounced): the scenarios, thresholds and problems
 * the editor shows are exactly what a save would store. Data files go by name only.
 */
export function useScriptAnalysis(config: LoadTestConfig, enabled: boolean) {
  const input = useMemo(
    () => ({
      script: config.script ?? '',
      baseUrl: config.baseUrl,
      variables: config.variables,
      dataFiles: config.dataFiles.map((f) => ({ name: f.name, content: '' })),
    }),
    [config.script, config.baseUrl, config.variables, config.dataFiles],
  );
  const debounced = useDebounced(input, 400);
  const query = useQuery({
    queryKey: ['load-test-script', debounced],
    queryFn: () => loadApi.analyzeScript(debounced),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  });
  return { ...query, pending: input !== debounced || query.isFetching };
}

/** Problems the server can't see: it gets data files by name only. */
export function scriptHints(config: LoadTestConfig): string[] {
  const out: string[] = [];
  const script = config.script ?? '';
  if (/__ENV\.BASE_URL\b(?!\s*(\|\||\?\?))/.test(script) && !config.baseUrl.trim()) out.push('The script reads __ENV.BASE_URL: set a base URL under Target');
  return out;
}

export interface ScriptEditorHandle {
  jumpTo: (line: number) => void;
}

/** A plain-text code editor: line numbers, problem lines marked, Tab indents, Enter keeps the indentation. */
export const ScriptEditor = forwardRef<
  ScriptEditorHandle,
  { value: string; onChange: (v: string) => void; errors?: K6Issue[]; warnings?: K6Issue[]; minRows?: number; maxRows?: number; label?: string }
>(function ScriptEditor({ value, onChange, errors = [], warnings = [], minRows = 16, maxRows = 32, label = 'k6 script' }, ref) {
  const area = useRef<HTMLTextAreaElement>(null);
  const escaped = useRef(false);
  const [scrollTop, setScrollTop] = useState(0);
  const lineCount = useMemo(() => value.split('\n').length, [value]);
  const marks = useMemo(() => {
    const m = new Map<number, { kind: 'error' | 'warning'; text: string }>();
    for (const w of warnings) if (w.line) m.set(w.line, { kind: 'warning', text: w.message });
    for (const e of errors) if (e.line) m.set(e.line, { kind: 'error', text: e.message });
    return m;
  }, [errors, warnings]);
  const rows = Math.min(maxRows, Math.max(minRows, lineCount + 1));
  const first = Math.max(0, Math.floor((scrollTop - PAD) / LINE) - 1);
  const last = Math.min(lineCount, first + rows + 3);

  useImperativeHandle(
    ref,
    () => ({
      jumpTo(line: number) {
        const ta = area.current;
        if (!ta) return;
        const lines = ta.value.split('\n');
        const n = Math.min(Math.max(1, line), lines.length);
        const start = lines.slice(0, n - 1).reduce((sum, l) => sum + l.length + 1, 0);
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(start, start + (lines[n - 1]?.length ?? 0));
        ta.scrollTop = Math.max(0, (n - 1) * LINE - ta.clientHeight / 3);
        ta.parentElement?.parentElement?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      },
    }),
    [],
  );

  /** Replaces [from, to) and keeps the browser's undo history where it can. */
  const replace = (ta: HTMLTextAreaElement, from: number, to: number, text: string, select?: [number, number]) => {
    ta.setSelectionRange(from, to);
    if (!document.execCommand('insertText', false, text)) {
      ta.setRangeText(text, from, to, 'end');
      onChange(ta.value);
    }
    if (select) ta.setSelectionRange(select[0], select[1]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const ta = e.currentTarget;
    if (e.key === 'Escape') {
      escaped.current = true;
      return;
    }
    if (e.key === 'Tab' && !escaped.current && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const { selectionStart: s, selectionEnd: end, value: v } = ta;
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      if (!e.shiftKey && !v.slice(s, end).includes('\n')) {
        replace(ta, s, end, INDENT);
        return;
      }
      // Indent or outdent every selected line.
      const blockEnd = v.indexOf('\n', end - (end > s && v[end - 1] === '\n' ? 1 : 0));
      const to = blockEnd === -1 ? v.length : blockEnd;
      const block = v.slice(lineStart, to).split('\n');
      const next = block.map((l) => (e.shiftKey ? l.replace(/^( {1,2}|\t)/, '') : INDENT + l)).join('\n');
      if (next === v.slice(lineStart, to)) return;
      const firstShift = e.shiftKey ? -(block[0]!.length - block[0]!.replace(/^( {1,2}|\t)/, '').length) : INDENT.length;
      replace(ta, lineStart, to, next, [Math.max(lineStart, s + firstShift), end + (next.length - (to - lineStart))]);
      return;
    }
    escaped.current = false;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const { selectionStart: s, selectionEnd: end, value: v } = ta;
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      const indent = /^[ \t]*/.exec(v.slice(lineStart, s))![0];
      const before = v.slice(lineStart, s).trimEnd();
      const opens = /[{[(]$/.test(before);
      if (!indent && !opens) return;
      e.preventDefault();
      const closes = opens && /^\s*[}\])]/.test(v.slice(end, v.indexOf('\n', end) === -1 ? v.length : v.indexOf('\n', end)));
      if (opens && closes) {
        const caret = s + 1 + indent.length + INDENT.length;
        replace(ta, s, end, `\n${indent}${INDENT}\n${indent}`, [caret, caret]);
      } else {
        replace(ta, s, end, `\n${indent}${opens ? INDENT : ''}`);
      }
    }
  };

  return (
    <div className="flex overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 transition-colors focus-within:border-zinc-600" style={{ height: rows * LINE + PAD * 2 }} data-testid="script-editor">
      <div aria-hidden className="relative w-11 shrink-0 overflow-hidden border-r border-zinc-800/80 bg-zinc-900/40 font-mono text-[11px] text-zinc-600 select-none">
        <div className="absolute inset-x-0 top-0" style={{ transform: `translateY(${PAD - scrollTop}px)` }}>
          {Array.from({ length: Math.max(0, last - first) }, (_, k) => {
            const n = first + k + 1;
            const mark = marks.get(n);
            return (
              <div
                key={n}
                title={mark?.text}
                className={clsx('absolute inset-x-0 pr-2 text-right', mark?.kind === 'error' && 'bg-rose-500/15 text-rose-300', mark?.kind === 'warning' && 'bg-amber-500/10 text-amber-300')}
                style={{ top: (n - 1) * LINE, height: LINE, lineHeight: `${LINE}px` }}
              >
                {n}
              </div>
            );
          })}
        </div>
      </div>
      <div className="relative min-w-0 flex-1">
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="absolute inset-x-0 top-0" style={{ transform: `translateY(${PAD - scrollTop}px)` }}>
            {[...marks].map(([n, mark]) => (
              <div key={n} className={clsx('absolute inset-x-0', mark.kind === 'error' ? 'bg-rose-500/[0.08]' : 'bg-amber-500/[0.05]')} style={{ top: (n - 1) * LINE, height: LINE }} />
            ))}
          </div>
        </div>
        <textarea
          ref={area}
          value={value}
          aria-label={label}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          wrap="off"
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          onKeyDown={onKeyDown}
          className="absolute inset-0 h-full w-full resize-none overflow-auto bg-transparent px-3 font-mono text-xs whitespace-pre text-zinc-200 caret-accent-300 outline-none selection:bg-accent-500/30"
          style={{ lineHeight: `${LINE}px`, paddingTop: PAD, paddingBottom: PAD, tabSize: 2 }}
        />
      </div>
    </div>
  );
});

/** Errors and warnings, each with a jump to its line. */
export function ScriptIssues({ analysis, extra = [], onJump }: { analysis: Pick<K6Analysis, 'errors' | 'warnings'>; extra?: string[]; onJump: (line: number) => void }) {
  const items = [
    ...analysis.errors.map((i) => ({ ...i, kind: 'error' as const })),
    ...extra.map((message) => ({ line: null, message, kind: 'error' as const })),
    ...analysis.warnings.map((i) => ({ ...i, kind: 'warning' as const })),
  ];
  if (!items.length) return null;
  return (
    <ul className="flex flex-col gap-1" data-testid="script-issues">
      {items.slice(0, 12).map((i, k) => (
        <li
          key={k}
          className={clsx(
            'flex items-start gap-2 rounded-md px-2 py-1.5 text-xs',
            i.kind === 'error' ? 'bg-rose-500/[0.07] text-rose-200' : 'bg-amber-500/[0.06] text-amber-100/90',
          )}
        >
          {i.kind === 'error' ? <CircleAlert className="mt-px size-3.5 shrink-0 text-rose-400" /> : <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-400" />}
          <span className="min-w-0 flex-1 leading-relaxed">{i.message}</span>
          {i.line && (
            <button
              type="button"
              onClick={() => onJump(i.line!)}
              className="tabular shrink-0 cursor-pointer rounded bg-zinc-900/80 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300 ring-1 ring-zinc-700/60 hover:text-zinc-50 hover:ring-zinc-500"
            >
              Line {i.line}
            </button>
          )}
        </li>
      ))}
      {items.length > 12 && <li className="px-2 text-xs text-zinc-500">…and {items.length - 12} more</li>}
    </ul>
  );
}

function hostsOf(urls: string[]): string[] {
  const out = new Set<string>();
  for (const u of urls) {
    try {
      out.add(new URL(u).host);
    } catch {
      // not a URL after all
    }
  }
  return [...out];
}

/** The parts of a script the platform acts on: lifecycle, modules, hosts and files. */
export function ScriptFacts({ analysis, dataFiles }: { analysis: K6Analysis; dataFiles: string[] }) {
  const hosts = hostsOf(analysis.urls);
  const have = new Set(dataFiles.map((f) => f.split(/[\\/]/).pop()));
  const fns = ['default', 'setup', 'teardown', 'handleSummary'].filter((f) => analysis.exports.includes(f));
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-xs sm:grid-cols-2" data-testid="script-facts">
      <Fact label="Functions">
        {fns.length ? fns.map((f) => <Chip key={f}>{f === 'default' ? 'default()' : `${f}()`}</Chip>) : <span className="text-zinc-500">none exported</span>}
        {analysis.scenarios
          .filter((s) => s.exec && s.exec !== 'default')
          .map((s) => (
            <Chip key={s.name}>{s.exec}()</Chip>
          ))}
      </Fact>
      <Fact label="Modules">
        {analysis.modules.length ? analysis.modules.map((m) => <Chip key={m}>{m}</Chip>) : <span className="text-zinc-500">none</span>}
      </Fact>
      <Fact label="Hosts" hint="Checked against the allowlist before every run; requests to other hosts fail.">
        {hosts.length ? (
          hosts.map((h) => (
            <Chip key={h} icon={<Globe />}>
              {h}
            </Chip>
          ))
        ) : (
          <span className="text-zinc-500">only the base URL</span>
        )}
      </Fact>
      <Fact label="Files" hint="open() reads the test's data files by name.">
        {analysis.files.length ? (
          analysis.files.map((f) => (
            <Chip key={f} tone={have.has(f) ? 'ok' : 'bad'} icon={have.has(f) ? <CircleCheck /> : <CircleAlert />}>
              {f}
            </Chip>
          ))
        ) : (
          <span className="text-zinc-500">none</span>
        )}
      </Fact>
    </dl>
  );
}

function Fact({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="mb-1 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase" title={hint}>
        {label}
      </dt>
      <dd className="flex flex-wrap gap-1">{children}</dd>
    </div>
  );
}

function Chip({ children, icon, tone }: { children: ReactNode; icon?: ReactNode; tone?: 'ok' | 'bad' }) {
  return (
    <span
      className={clsx(
        'inline-flex h-5 max-w-full items-center gap-1 truncate rounded px-1.5 font-mono text-[11px] ring-1 ring-inset [&_svg]:size-3 [&_svg]:shrink-0',
        tone === 'bad' ? 'bg-rose-500/10 text-rose-200 ring-rose-500/25' : tone === 'ok' ? 'bg-emerald-500/10 text-emerald-200 ring-emerald-500/20' : 'bg-zinc-800/70 text-zinc-300 ring-zinc-700/50',
      )}
    >
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

/** One line per scenario: executor and the function it runs. */
export function scenarioLine(s: Scenario): string {
  const fn = s.exec && s.exec !== 'default' ? ` · runs ${s.exec}()` : '';
  return `${EXECUTOR_META[s.executor.type].label}${fn}`;
}

/** The editor's script card: header actions, the editor, problems, and what Opsvorn read from it. */
export function ScriptCard({
  value,
  onChange,
  name,
  analysis,
  pending,
  hints,
  dataFiles,
}: {
  value: string;
  onChange: (v: string) => void;
  name: string;
  analysis: K6Analysis | undefined;
  pending: boolean;
  hints: string[];
  dataFiles: string[];
}) {
  const editor = useRef<ScriptEditorHandle>(null);
  const file = useRef<HTMLInputElement>(null);
  const errors = analysis?.errors.length ?? 0;
  const warnings = analysis?.warnings.length ?? 0;
  const overVus = analysis?.scenarios.some((s) => maxVusOf(s.executor) > MAX_SCRIPT_VUS);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-zinc-50">
            <FileCode2 className="size-4 text-accent-300" />
            k6 script
            {pending ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] font-normal text-zinc-500">
                <Spinner className="size-3" />
                Checking…
              </span>
            ) : analysis ? (
              errors ? (
                <Badge tone="rose">
                  {errors} problem{errors === 1 ? '' : 's'}
                </Badge>
              ) : warnings ? (
                <Badge tone="amber">
                  {warnings} warning{warnings === 1 ? '' : 's'}
                </Badge>
              ) : (
                <Badge tone="emerald">Looks good</Badge>
              )
            ) : null}
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Scenarios and thresholds come from <code className="text-zinc-300">export const options</code>. Each VU runs in its own isolate, at most {MAX_SCRIPT_VUS} per
            location.
          </p>
        </div>
        <div className="flex gap-1.5">
          <Button size="sm" variant="ghost" icon={<Upload />} onClick={() => file.current?.click()}>
            Open file
          </Button>
          <Button size="sm" variant="ghost" icon={<Download />} onClick={() => downloadText(`${slugify(name) || 'script'}.js`, value, 'text/javascript')} disabled={!value.trim()}>
            Download
          </Button>
          <input
            ref={file}
            type="file"
            accept=".js,.mjs,.ts,text/javascript"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              if (f.size > 500_000) {
                toast.error('Scripts can be at most 500 KB');
                return;
              }
              void f.text().then((text) => {
                onChange(text);
                toast.success(`Loaded ${f.name}`);
              });
            }}
          />
        </div>
      </div>
      <ScriptEditor ref={editor} value={value} onChange={onChange} errors={analysis?.errors} warnings={analysis?.warnings} />
      <div className="flex items-center justify-between gap-3 text-[11px] text-zinc-600">
        <span>Tab indents · Shift+Tab outdents · Esc then Tab leaves the editor</span>
        <span className="tabular">{value.split('\n').length.toLocaleString()} lines</span>
      </div>
      {analysis && <ScriptIssues analysis={analysis} extra={hints} onJump={(line) => editor.current?.jumpTo(line)} />}
      {analysis && !errors && (
        <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-3">
          <div className="mb-2.5 flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">
            <ListChecks className="size-3.5" />
            Read from the script
          </div>
          <ScriptFacts analysis={analysis} dataFiles={dataFiles} />
          {overVus && <p className="mt-2 text-xs text-amber-200">Lower the VUs in options: script tests run at most {MAX_SCRIPT_VUS} VUs per location.</p>}
        </div>
      )}
    </div>
  );
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}
