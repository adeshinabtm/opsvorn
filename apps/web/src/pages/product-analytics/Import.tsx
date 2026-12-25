// History import on the setup page: Amplitude and Mixpanel exports and Segment archives. Files are
// read in the browser (gzip is unpacked with DecompressionStream) and sent one after another, in
// chunks of JSON lines, to POST /analytics/import, so a large export never meets the body limit and
// shows its progress. Records keep their insert ids, so importing a file twice stores nothing new.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { FileUp, History } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import { CodeBlock, SectionCard } from '../../components/data';
import { Field, SegmentedControl, Select } from '../../components/form';
import { Badge, type BadgeTone } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatBytes, formatNumber } from '../../lib/format';
import { analyticsApi, type AnalyticsImportFormat, type AnalyticsImportResult, type AnalyticsSettings, type AnalyticsSource } from './api';

const FORMATS: Array<{ value: AnalyticsImportFormat; label: string }> = [
  { value: 'auto', label: 'Detect' },
  { value: 'amplitude', label: 'Amplitude' },
  { value: 'mixpanel', label: 'Mixpanel' },
  { value: 'segment', label: 'Segment' },
];

/** Characters per request: far below the server's body limit even for multi-byte text. */
const CHUNK_CHARS = 2 * 1024 * 1024;
const SHOWN_ERRORS = 3;

type Totals = Pick<AnalyticsImportResult, 'records' | 'events' | 'duplicates' | 'profiles' | 'tooOld' | 'skipped'>;
type Status = 'queued' | 'reading' | 'importing' | 'done' | 'failed';

interface Job {
  id: number;
  name: string;
  size: number;
  status: Status;
  /** Share of the file sent, 0..1. */
  progress: number;
  totals: Totals;
  /** Errors with their line (or array position) in the whole file. */
  errors: Array<{ line: number; error: string }>;
  unit: 'line' | 'record';
  message: string | null;
}

const EMPTY: Totals = { records: 0, events: 0, duplicates: 0, profiles: 0, tooOld: 0, skipped: 0 };

const STATUS: Record<Status, { label: string; tone: BadgeTone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  reading: { label: 'Reading', tone: 'sky' },
  importing: { label: 'Importing', tone: 'accent' },
  done: { label: 'Imported', tone: 'emerald' },
  failed: { label: 'Failed', tone: 'rose' },
};

async function readText(file: File): Promise<string> {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const gzip = /\.gz$/i.test(file.name) || (head[0] === 0x1f && head[1] === 0x8b);
  if (!gzip) return file.text();
  // TS 5.9's lib types DecompressionStream's readable side as BufferSource rather than Uint8Array.
  const unzip = new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>;
  return new Response(file.stream().pipeThrough(unzip)).text();
}

interface Chunk {
  body: string;
  /** Line (or record) number of the chunk's first line, minus one. */
  offset: number;
  /** Characters of the file read once this chunk is sent. */
  end: number;
}

const isResults = (v: unknown): v is { results: unknown[] } =>
  typeof v === 'object' && v !== null && Array.isArray((v as { results?: unknown }).results) && !('event' in v) && !('event_type' in v);

/** Records of a whole-file JSON array, Mixpanel `{ results }` or pretty-printed record; null for JSON lines. */
function documentOf(text: string): unknown[] | null {
  const body = text.trim();
  const nl = body.indexOf('\n');
  let doc: unknown;
  try {
    if (nl < 0) {
      doc = JSON.parse(body);
    } else {
      const firstLine = body.slice(0, nl).trim();
      if (!firstLine.startsWith('[') && !firstLine.startsWith('{')) return null;
      try {
        JSON.parse(firstLine);
        return null;
      } catch {
        // Not a complete record: a pretty-printed document, or JSON lines with a broken first line.
      }
      doc = JSON.parse(body);
    }
  } catch {
    // Sent as lines: the server reports each unreadable one.
    return null;
  }
  if (Array.isArray(doc)) return doc;
  if (isResults(doc)) return doc.results;
  return nl < 0 ? null : [doc];
}

/**
 * JSON lines are cut on line boundaries. A JSON array (or Mixpanel's `{ results }`) is parsed here
 * and re-sent as JSON lines, one record per line.
 */
function plan(text: string): { unit: Job['unit']; total: number; chunks: () => Generator<Chunk> } {
  const records = documentOf(text);
  if (!records) {
    return {
      unit: 'line',
      total: text.length,
      chunks: function* () {
        let pos = 0;
        let line = 0;
        while (pos < text.length) {
          let end = Math.min(pos + CHUNK_CHARS, text.length);
          if (end < text.length) {
            const nl = text.lastIndexOf('\n', end);
            // A line longer than a chunk is sent whole (the server reports it as too large).
            end = nl >= pos ? nl + 1 : text.indexOf('\n', end) + 1 || text.length;
          }
          const body = text.slice(pos, end);
          yield { body, offset: line, end };
          for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) line++;
          pos = end;
        }
      },
    };
  }
  return {
    unit: 'record',
    total: records.length,
    chunks: function* () {
      let i = 0;
      while (i < records.length) {
        const offset = i;
        let size = 0;
        const out: string[] = [];
        while (i < records.length && (size < CHUNK_CHARS || !out.length)) {
          const s = JSON.stringify(records[i++]);
          out.push(s);
          size += s.length + 1;
        }
        yield { body: out.join('\n'), offset, end: i };
      }
    },
  };
}

const plural = (n: number, word: string) => `${formatNumber(n)} ${word}${n === 1 ? '' : 's'}`;

function summary(t: Totals): string {
  const parts = [plural(t.events, 'event')];
  if (t.profiles || !t.events) parts.push(plural(t.profiles, 'profile update'));
  if (t.duplicates) parts.push(`${formatNumber(t.duplicates)} already imported`);
  if (t.tooOld) parts.push(`${formatNumber(t.tooOld)} older than retention`);
  if (t.skipped) parts.push(`${formatNumber(t.skipped)} skipped`);
  return parts.join(' · ');
}

export function ImportCard({ settings, sources }: { settings: AnalyticsSettings; sources: AnalyticsSource[] }) {
  const canImport = useCan('responder');
  const qc = useQueryClient();
  const [format, setFormat] = useState<AnalyticsImportFormat>('auto');
  const [sourceId, setSourceId] = useState('');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);

  const update = (id: number, patch: Partial<Job> | ((j: Job) => Partial<Job>)) =>
    setJobs((list) => list.map((j) => (j.id === id ? { ...j, ...(typeof patch === 'function' ? patch(j) : patch) } : j)));

  async function run(files: File[]) {
    if (!files.length || busy) return;
    const queued = files.map((file): { file: File; job: Job } => ({
      file,
      job: { id: nextId.current++, name: file.name, size: file.size, status: 'queued', progress: 0, totals: EMPTY, errors: [], unit: 'line', message: null },
    }));
    setJobs((list) => [...queued.map((q) => q.job), ...list].slice(0, 20));
    setBusy(true);
    let imported = false;
    for (const { file, job } of queued) {
      try {
        update(job.id, { status: 'reading' });
        const text = await readText(file);
        const p = plan(text);
        update(job.id, { status: 'importing', unit: p.unit });
        for (const chunk of p.chunks()) {
          const res = await analyticsApi.importChunk(chunk.body, { format, sourceId: sourceId || null });
          imported ||= res.events + res.profiles > 0;
          update(job.id, (j) => ({
            progress: p.total ? chunk.end / p.total : 1,
            totals: {
              records: j.totals.records + res.records,
              events: j.totals.events + res.events,
              duplicates: j.totals.duplicates + res.duplicates,
              profiles: j.totals.profiles + res.profiles,
              tooOld: j.totals.tooOld + res.tooOld,
              skipped: j.totals.skipped + res.skipped,
            },
            errors: [...j.errors, ...res.errors.map((e) => ({ line: e.line + chunk.offset, error: e.error }))].slice(0, SHOWN_ERRORS),
          }));
        }
        update(job.id, { status: 'done', progress: 1 });
      } catch (err) {
        update(job.id, { status: 'failed', message: err instanceof SyntaxError ? `Not JSON: ${err.message}` : errorMessage(err) });
      }
    }
    setBusy(false);
    if (imported) void qc.invalidateQueries({ queryKey: ['analytics'] });
  }

  const pick = (list: FileList | null) => void run(Array.from(list ?? []));
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (canImport) pick(e.dataTransfer.files);
  };

  const curl = `# JSON lines, a JSON array or a gzip of either; up to 16 MB per request. Records keep their
# insert ids, so sending a file twice stores nothing new.
curl -X POST '${settings.endpoints.importUrl}?format=${format}${sourceId ? `&sourceId=${sourceId}` : ''}' \\
  -H 'X-Opsvorn-Key: <ingest key>' \\
  -H 'Content-Type: application/x-ndjson' \\
  --data-binary @export.json.gz`;

  return (
    <SectionCard
      title="Import history"
      icon={<History />}
      description="Bring past events and people from Amplitude, Mixpanel or a Segment archive. Identity merges, sessions and rollups are rebuilt as if the data had been sent live."
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Format">
            <SegmentedControl<AnalyticsImportFormat> size="sm" value={format} onChange={setFormat} options={FORMATS} />
          </Field>
          <Field label="Attribute to source">
            <Select
              aria-label="Source"
              inputSize="sm"
              className="w-56"
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
              placeholder="No source"
              options={sources.map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
        </div>
        <div
          role="button"
          tabIndex={canImport ? 0 : -1}
          aria-disabled={!canImport || busy}
          onClick={() => canImport && !busy && input.current?.click()}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && canImport && !busy) {
              e.preventDefault();
              input.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (canImport && !busy) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={clsx(
            'focus-ring flex flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-6 text-center transition-colors',
            !canImport || busy ? 'cursor-not-allowed border-zinc-800 opacity-60' : 'cursor-pointer border-zinc-700 hover:border-zinc-500 hover:bg-zinc-900/40',
            dragging && 'border-accent-400 bg-accent-500/5',
          )}
        >
          <FileUp className="size-5 text-zinc-500" />
          <div className="text-[13px] font-medium text-zinc-200">{busy ? 'Importing…' : 'Drop export files here, or click to choose'}</div>
          <div className="text-xs text-zinc-500">
            {canImport ? 'JSON lines (.json, .jsonl, .ndjson), a JSON array, or gzip of either — Amplitude Export API, Mixpanel raw export and Engage, Segment archives' : 'Importing needs the responder role'}
          </div>
          <input
            ref={input}
            type="file"
            multiple
            accept=".json,.jsonl,.ndjson,.txt,.gz,application/json,application/gzip"
            className="hidden"
            onChange={(e) => {
              pick(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        {jobs.length > 0 && (
          <ul className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
            {jobs.map((j) => (
              <li key={j.id} className="flex flex-col gap-1.5 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 truncate text-[13px] font-medium text-zinc-200" title={j.name}>
                    {j.name}
                  </span>
                  <span className="shrink-0 text-xs text-zinc-500">{formatBytes(j.size)}</span>
                  <Badge tone={STATUS[j.status].tone} className="ml-auto">
                    {STATUS[j.status].label}
                    {j.status === 'importing' && ` ${Math.round(j.progress * 100)}%`}
                  </Badge>
                </div>
                {(j.status === 'importing' || j.status === 'reading') && (
                  <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
                    <div className="h-full rounded-full bg-accent-500 transition-[width]" style={{ width: `${Math.max(2, j.progress * 100)}%` }} />
                  </div>
                )}
                {j.totals.records > 0 && <div className="text-xs text-zinc-400">{summary(j.totals)}</div>}
                {j.message && <div className="text-xs text-rose-300">{j.message}</div>}
                {j.errors.map((e) => (
                  <div key={`${e.line}:${e.error}`} className="font-mono text-[11px] text-amber-300/90">
                    {j.unit === 'line' ? 'Line' : 'Record'} {formatNumber(e.line)}: {e.error}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        )}
        <details className="group">
          <summary className="cursor-pointer text-xs text-zinc-500 select-none hover:text-zinc-300">From the command line</summary>
          <CodeBlock className="mt-2" code={curl} />
        </details>
      </div>
    </SectionCard>
  );
}
