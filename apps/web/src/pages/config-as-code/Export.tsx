import { keepPreviousData, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Archive, Download, FileText, KeyRound, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { CodeBlock, CopyButton, EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Field, MultiSelect, Select, Toggle } from '../../components/form';
import { buttonClass } from '../../components/ui';
import { exportUrl, gitopsApi, useKinds, useSources, type ExportQuery } from './api';
import { Section } from './parts';

/** Quotes a shell word when needed. */
const sh = (s: string) => (/^[\w./:@=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function ExportTab() {
  const [kinds, setKinds] = useState<string[]>([]);
  const [managedOnly, setManagedOnly] = useState(false);
  const [dependencies, setDependencies] = useState(true);
  const [ids, setIds] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const kindsQ = useKinds();
  const sources = useSources();

  const query: ExportQuery = useMemo(
    () => ({
      kinds: kinds.length ? kinds.join(',') : undefined,
      managedOnly: managedOnly || undefined,
      sourceId: managedOnly && sourceId ? sourceId : undefined,
      dependencies: kinds.length ? dependencies : undefined,
      ids: ids || undefined,
    }),
    [kinds, managedOnly, sourceId, dependencies, ids],
  );
  const debounced = useDebounced(query, 300);
  const q = useQuery({
    queryKey: ['gitops', 'export-files', debounced],
    queryFn: () => gitopsApi.exportFiles(debounced),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const files = q.data?.files ?? [];
  const file = files.find((f) => f.path === selected) ?? files[0];

  const sourceName = sources.data?.sources.find((s) => s.id === sourceId)?.name;
  const plural = (k: string) => kindsQ.data?.kinds.find((x) => x.kind === k)?.plural ?? k.toLowerCase();
  const cli = [
    'opsvornctl export',
    ...kinds.map((k) => plural(k)),
    managedOnly && '--managed',
    managedOnly && sourceId && `--source ${sh(sourceId === 'manual' ? 'manual' : (sourceName ?? sourceId))}`,
    kinds.length && !dependencies && '--no-dependencies',
    ids && '--ids',
    '-d opsvorn/',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(300px,360px)_minmax(0,1fr)]">
      <div className="space-y-4">
        <Section title="What to export">
          <div className="space-y-4">
            <Field label="Kinds" hint="Leave empty for every kind you can read.">
              <MultiSelect
                value={kinds}
                onChange={setKinds}
                placeholder="All kinds"
                options={(kindsQ.data?.kinds ?? []).map((k) => ({ value: k.kind, label: k.kind, hint: k.category }))}
              />
            </Field>
            {kinds.length > 0 && (
              <Toggle
                size="sm"
                checked={dependencies}
                onChange={setDependencies}
                label="Include dependencies"
                description="Also export the channels, services, users and other resources these reference, so the documents apply on their own."
              />
            )}
            <Toggle size="sm" checked={managedOnly} onChange={setManagedOnly} label="Only resources managed by code" />
            {managedOnly && (
              <Field label="Managed by">
                <Select
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                  options={[
                    { value: '', label: 'Any source' },
                    { value: 'manual', label: 'Editor, CLI and API' },
                    ...(sources.data?.sources ?? []).map((s) => ({ value: s.id, label: s.name })),
                  ]}
                />
              </Field>
            )}
            <Toggle
              size="sm"
              checked={ids}
              onChange={setIds}
              label="Pin resource ids"
              description="Record each resource's id as an annotation, so the documents stay bound to these resources when they are renamed."
            />
          </div>
        </Section>

        <Section title="Download">
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <a href={exportUrl({ ...query, format: 'yaml', download: true })} download className={buttonClass('primary', 'sm')}>
                <Download className="size-3.5" />
                One YAML file
              </a>
              <a href={exportUrl({ ...query, format: 'tar' })} download className={buttonClass('secondary', 'sm')}>
                <Archive className="size-3.5" />
                File per kind (.tar.gz)
              </a>
            </div>
            <p className="text-[11px] leading-relaxed text-zinc-500">
              Secret values are never exported; documents reference them with secretRef. Planning an export against this organization shows no changes, so
              you can move to code one kind at a time.
            </p>
            <div>
              <div className="mb-1 text-[11px] text-zinc-500">The same with opsvornctl</div>
              <CodeBlock code={cli} wrap />
            </div>
          </div>
        </Section>
      </div>

      <div className="min-w-0 space-y-4">
        {q.data && (q.data.secretsNeeded.length > 0 || q.data.warnings.length > 0 || q.data.skippedKinds.length > 0) && (
          <div className="space-y-2">
            {q.data.secretsNeeded.length > 0 && (
              <div className="rounded-lg border border-zinc-800 px-3 py-2.5 text-xs">
                <div className="mb-1.5 flex items-center gap-1.5 font-medium text-zinc-300">
                  <KeyRound className="size-3.5 text-zinc-500" />
                  Secrets the documents reference
                </div>
                <ul className="space-y-1 text-zinc-400">
                  {q.data.secretsNeeded.map((s) => (
                    <li key={s.name}>
                      <code className="text-zinc-200">{s.name}</code>: {s.keys.join(', ')}{' '}
                      <span className="text-zinc-500">
                        (used by {s.usedBy.slice(0, 4).join(', ')}
                        {s.usedBy.length > 4 ? ` and ${s.usedBy.length - 4} more` : ''})
                      </span>
                      {!s.exists && <span className="text-amber-300"> · not stored in Opsvorn</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(q.data.warnings.length > 0 || q.data.skippedKinds.length > 0) && (
              <div className="rounded-lg border border-amber-500/25 bg-amber-500/[0.05] px-3 py-2.5 text-xs text-amber-200/90">
                <div className="mb-1 flex items-center gap-1.5 font-medium">
                  <TriangleAlert className="size-3.5" />
                  Notes
                </div>
                <ul className="list-disc space-y-0.5 pl-4">
                  {q.data.skippedKinds.map((s) => (
                    <li key={s.kind}>
                      {s.kind} skipped: {s.reason}
                    </li>
                  ))}
                  {q.data.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <Section
          title={
            <span className="flex items-center gap-2">
              Preview
              {q.data && (
                <span className="tabular text-xs font-normal text-zinc-500">
                  {q.data.documents} document{q.data.documents === 1 ? '' : 's'} in {files.length} file{files.length === 1 ? '' : 's'}
                </span>
              )}
              {q.isFetching && !q.isLoading && <span className="text-[11px] font-normal text-zinc-600">updating…</span>}
            </span>
          }
          actions={file ? <CopyButton text={file.content} label="Copy file" /> : undefined}
        >
          {q.isLoading ? (
            <LoadingState />
          ) : q.error ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : files.length === 0 ? (
            <EmptyState compact icon={<FileText />} title="Nothing to export" description="No resources match the selection." />
          ) : (
            <div className="grid gap-3 lg:grid-cols-[200px_minmax(0,1fr)]">
              <nav className="space-y-0.5">
                {files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => setSelected(f.path)}
                    className={clsx(
                      'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs transition-colors',
                      f.path === file?.path ? 'bg-accent-500/10 text-accent-200' : 'text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200',
                    )}
                  >
                    <FileText className="size-3.5 shrink-0" />
                    <span className="truncate">{f.path}</span>
                    <span className="tabular ml-auto text-[10px] text-zinc-600">{f.content.split('\n').length}</span>
                  </button>
                ))}
              </nav>
              {file && (
                <pre className="max-h-[70vh] min-h-[320px] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre text-zinc-300">
                  {file.content}
                </pre>
              )}
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}
