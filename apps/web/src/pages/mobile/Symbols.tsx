// Debug symbols: source maps, R8 / ProGuard mappings, dSYMs and ELF symbol files used to turn raw
// mobile stack traces into function, file and line. Uploads re-symbolicate recent crashes.
import { MOBILE_PLATFORM_LABELS, type MobileEndpoints, SYMBOL_KIND_LABELS, SYMBOL_KINDS, type SymbolFile, type SymbolKind, type SymbolUploadResult } from '@shared/mobile';
import { clsx } from 'clsx';
import { CheckCircle2, FileUp, FileWarning, Terminal, Trash2, Upload } from 'lucide-react';
import { type DragEvent, type FormEvent, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { CodeBlock, EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, SearchInput, Select } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatCompact, relativeTime } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { mobileApi, type SymbolUploadMeta, useMobileApps, useMobileSymbols } from './api';
import { FilterSelect, MobileHeader, useParam } from './common';

const KIND_TONES: Record<SymbolKind, 'sky' | 'emerald' | 'violet' | 'amber'> = { sourcemap: 'amber', r8: 'emerald', macho: 'sky', elf: 'violet' };

/** The kind a file name suggests (the server detects the format from the contents either way). */
export function guessKind(name: string): SymbolKind | '' {
  const n = name.toLowerCase();
  if (n.endsWith('.map') || n.endsWith('.bundle.map') || n.endsWith('.js.map')) return 'sourcemap';
  if (n === 'mapping.txt' || n.endsWith('mapping.txt') || n.includes('proguard')) return 'r8';
  if (n.includes('.dsym') || n.endsWith('.dwarf')) return 'macho';
  if (n.endsWith('.so') || n.endsWith('.debug') || n.endsWith('.sym') || n.endsWith('.symbols')) return 'elf';
  return '';
}

function summaryText(f: SymbolFile): string {
  const s = f.summary;
  const count = (k: string, one: string, many: string) => {
    const v = s[k];
    return typeof v === 'number' ? `${formatCompact(v)} ${v === 1 ? one : many}` : null;
  };
  if (f.kind === 'sourcemap') return [count('sources', 'source', 'sources'), count('names', 'name', 'names'), s.hasSourcesContent ? 'with source' : null].filter(Boolean).join(' · ');
  if (f.kind === 'r8') return count('classes', 'class', 'classes') ?? '';
  return [count('symbols', 'symbol', 'symbols'), s.lineRows ? count('lineRows', 'line row', 'line rows') : 'no line table'].filter(Boolean).join(' · ');
}

function fileSub(f: SymbolFile): string {
  const platform = f.platform ? ((MOBILE_PLATFORM_LABELS as Record<string, string>)[f.platform] ?? f.platform) : null;
  return [platform, f.arch].filter(Boolean).join(' · ');
}

export default function MobileSymbolsPage() {
  useDocumentTitle('Mobile symbols');
  const canWrite = useCan('responder');
  const canDelete = useCan('admin');
  const [kind, setKind] = useParam('kind');
  const [service, setService] = useParam('service');
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 300);
  const [uploading, setUploading] = useState(false);
  const apps = useMobileApps();
  const services = useMemo(() => [...new Set((apps.data?.apps ?? []).map((a) => a.service))].sort(), [apps.data]);
  const symbols = useMobileSymbols({ kind: (SYMBOL_KINDS as readonly string[]).includes(kind) ? (kind as SymbolKind) : undefined, service: service || undefined, q: q || undefined });
  const remove = useAction((f: SymbolFile) => mobileApi.deleteSymbols(f.id), { invalidate: [['mobile', 'symbols']], success: 'Symbol file deleted' });
  return (
    <div>
      <MobileHeader
        tab="symbols"
        actions={
          canWrite && (
            <Button variant="primary" size="sm" icon={<Upload />} onClick={() => setUploading(true)}>
              Upload symbols
            </Button>
          )
        }
        filters={
          <>
            <FilterSelect label="Kind" value={kind} all="All kinds" onChange={(v) => setKind(v || null)} options={SYMBOL_KINDS.map((k) => ({ value: k, label: SYMBOL_KIND_LABELS[k] }))} />
            <FilterSelect label="Service" value={service} all="All services" onChange={(v) => setService(v || null)} options={services.map((s) => ({ value: s, label: s }))} />
            <SearchInput value={text} onChange={setText} placeholder="Search name, version, debug id…" className="sm:w-72" />
          </>
        }
      />
      <QueryState query={symbols}>
        {(data) =>
          data.files.length === 0 ? (
            <Card>
              <EmptyState
                icon={<FileUp />}
                title={kind || service || q ? 'No symbol files match' : 'No symbol files yet'}
                description="Upload source maps (React Native), R8 mapping files (Android), dSYMs (iOS) and ELF symbols (NDK, Flutter) so crash stack traces show function names, files and lines."
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    {canWrite && (
                      <Button variant="primary" size="sm" icon={<Upload />} onClick={() => setUploading(true)}>
                        Upload symbols
                      </Button>
                    )}
                    <Button size="sm" icon={<Terminal />} onClick={() => document.getElementById('symbols-cli')?.scrollIntoView({ behavior: 'smooth' })}>
                      Upload from CI
                    </Button>
                  </div>
                }
              />
            </Card>
          ) : (
            <SectionCard
              title="Symbol files"
              description={`${data.files.length}${data.files.length >= 200 ? '+' : ''} file${data.files.length === 1 ? '' : 's'}, up to ${formatBytes(data.maxBytes)} per upload`}
              bodyClassName="p-0"
            >
              <Table>
                <THead>
                  <TH>File</TH>
                  <TH>Kind</TH>
                  <TH>Service</TH>
                  <TH>Version</TH>
                  <TH>Debug id</TH>
                  <TH className="text-right">Size</TH>
                  <TH>Contents</TH>
                  <TH>Uploaded</TH>
                  <TH className="w-10" />
                </THead>
                <tbody>
                  {data.files.map((f) => (
                    <TR key={f.id}>
                      <TD className="max-w-64">
                        <div className="truncate font-mono text-xs text-zinc-100" title={f.name ?? undefined}>
                          {f.name ?? '—'}
                        </div>
                        {fileSub(f) && <div className="mt-0.5 text-[11px] text-zinc-500">{fileSub(f)}</div>}
                      </TD>
                      <TD>
                        <Badge tone={KIND_TONES[f.kind]}>{SYMBOL_KIND_LABELS[f.kind]}</Badge>
                      </TD>
                      <TD className="font-mono text-xs whitespace-nowrap text-zinc-300">{f.service ?? <span className="text-zinc-600">any</span>}</TD>
                      <TD className="font-mono text-xs whitespace-nowrap text-zinc-300">
                        {f.version ?? <span className="text-zinc-600">any</span>}
                        {f.build && <div className="text-[11px] text-zinc-500">({f.build})</div>}
                      </TD>
                      <TD className="max-w-32">
                        {f.debugId ? (
                          <span className="block truncate font-mono text-[11px] text-zinc-400" title={f.debugId}>
                            {f.debugId}
                          </span>
                        ) : (
                          <span className="text-xs text-zinc-600">—</span>
                        )}
                      </TD>
                      <TD className="tabular text-right text-xs whitespace-nowrap text-zinc-400" title={f.storedBytes !== f.sizeBytes ? `${formatBytes(f.storedBytes)} stored` : undefined}>
                        {formatBytes(f.sizeBytes)}
                      </TD>
                      <TD className="text-xs text-zinc-500">{summaryText(f) || '—'}</TD>
                      <TD className="text-xs whitespace-nowrap text-zinc-500" title={f.uploadedAt}>
                        {relativeTime(f.uploadedAt)}
                        <div className="text-zinc-600">{f.source === 'ui' ? 'Opsvorn upload' : f.source}</div>
                      </TD>
                      <TD>
                        {canDelete && (
                          <IconButton
                            label="Delete symbol file"
                            size="sm"
                            onClick={async () => {
                              if (
                                await confirmDialog({
                                  title: `Delete ${f.name ?? 'this symbol file'}?`,
                                  message: 'Crashes already symbolicated keep their frames; new crashes that need it will show raw addresses.',
                                  confirmLabel: 'Delete',
                                  danger: true,
                                })
                              )
                                remove.mutate(f);
                            }}
                          >
                            <Trash2 />
                          </IconButton>
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </SectionCard>
          )
        }
      </QueryState>
      <CliHelp endpoints={apps.data?.endpoints} />
      {uploading && <UploadModal services={services} defaultService={service} onClose={() => setUploading(false)} />}
    </div>
  );
}

function CliHelp({ endpoints }: { endpoints: MobileEndpoints | undefined }) {
  const intake = endpoints?.symbolIntake ?? location.origin;
  const api = endpoints?.symbols ?? `${location.origin}/api/v1/mobile/symbols`;
  return (
    <SectionCard
      title="Upload from CI"
      description={
        <>
          Upload with <code className="text-zinc-300">curl</code> and a{' '}
          <Link to="/profile" className="text-accent-300 hover:underline">
            user API key
          </Link>
          . Compatible <code className="text-zinc-300">datadog-ci</code> uploads also work unchanged with an ingest key (<code className="text-zinc-300">vgi_…</code>) from{' '}
          <Link to="/data-sources/keys" className="text-accent-300 hover:underline">
            Data sources
          </Link>
          .
        </>
      }
      className="mt-4"
    >
      <div id="symbols-cli" className="grid gap-3 lg:grid-cols-2">
        <CodeBlock
          label="Opsvorn: curl (any kind, e.g. an R8 mapping file)"
          code={[
            `curl -X POST ${api} \\`,
            '  -H "Authorization: Bearer $OPSVORN_API_KEY" \\',
            '  -F service=acme-shop-android -F version=4.2.0 -F build=420 \\',
            '  -F file=@app/build/outputs/mapping/release/mapping.txt',
          ].join('\n')}
        />
        <CodeBlock
          label="Compatible CLI: datadog-ci (React Native source maps, dSYMs, Flutter)"
          code={[
            'export DATADOG_API_KEY=vgi_…',
            `export DATADOG_SOURCEMAP_INTAKE_URL=${intake}`,
            `export DATADOG_DSYM_INTAKE_URL=${intake}`,
            '',
            'npx @datadog/datadog-ci react-native upload --platform ios \\',
            '  --service acme-shop --bundle main.jsbundle --sourcemap main.jsbundle.map \\',
            '  --release-version 4.2.0 --build-version 420',
            'npx @datadog/datadog-ci dsyms upload ./build/dSYMs',
            'npx @datadog/datadog-ci flutter-symbols upload --service-name acme-shop \\',
            '  --dart-symbols-location build/symbols --android-mapping',
          ].join('\n')}
        />
      </div>
    </SectionCard>
  );
}

function UploadModal({ services, defaultService, onClose }: { services: string[]; defaultService: string; onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [meta, setMeta] = useState<Required<Pick<SymbolUploadMeta, 'service' | 'version' | 'build' | 'platform' | 'debugId' | 'arch'>> & { kind: SymbolKind | '' }>({
    kind: '',
    service: defaultService,
    version: '',
    build: '',
    platform: '',
    debugId: '',
    arch: '',
  });
  const [result, setResult] = useState<SymbolUploadResult | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const set = <K extends keyof typeof meta>(k: K, v: (typeof meta)[K]) => setMeta((m) => ({ ...m, [k]: v }));
  const upload = useAction((f: File) => mobileApi.uploadSymbols(f, { ...meta, kind: meta.kind || undefined }), {
    invalidate: [['mobile', 'symbols'], ['mobile', 'issue'], ['mobile', 'crash'], ['mobile', 'issues'], ['mobile', 'overview']],
    success: (r) => `Uploaded ${r.files.length} symbol file${r.files.length === 1 ? '' : 's'}`,
    onSuccess: setResult,
  });
  const pick = (f: File | null | undefined) => {
    if (!f) return;
    setFile(f);
    setResult(null);
    const guessed = guessKind(f.name);
    if (guessed) set('kind', guessed);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    pick(e.dataTransfer.files[0]);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (file) upload.mutate(file);
  };
  const needsVersion = meta.kind === 'sourcemap' || meta.kind === 'r8';
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Upload />}
      title="Upload symbols"
      description="The format is detected from the file. Zip archives of dSYM bundles are unpacked."
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="mobile-symbols-form" loading={upload.isPending} disabled={!file}>
              Upload
            </Button>
          </>
        )
      }
    >
      {result ? (
        <UploadResult result={result} />
      ) : (
        <form id="mobile-symbols-form" onSubmit={submit} className="flex flex-col gap-4">
          <button
            type="button"
            onClick={() => input.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={clsx(
              'focus-ring flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition-colors',
              dragging ? 'border-accent-400 bg-accent-500/10' : file ? 'border-zinc-700 bg-zinc-900/40' : 'border-zinc-700 hover:border-zinc-500',
            )}
          >
            <FileUp className="size-6 text-zinc-500" />
            {file ? (
              <span className="text-sm text-zinc-200">
                <span className="font-mono">{file.name}</span> <span className="text-zinc-500">({formatBytes(file.size)})</span>
              </span>
            ) : (
              <span className="text-sm text-zinc-400">Drop a file here or click to choose</span>
            )}
            <span className="text-xs text-zinc-500">.map, mapping.txt, dSYM (zipped or the DWARF file), .so, .symbols</span>
          </button>
          <input ref={input} type="file" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
          <FormGrid>
            <Field label="Kind">
              <Select
                value={meta.kind}
                onChange={(e) => set('kind', e.target.value as SymbolKind | '')}
                placeholder="Detect from the file"
                options={SYMBOL_KINDS.map((k) => ({ value: k, label: SYMBOL_KIND_LABELS[k] }))}
              />
            </Field>
            <Field label="Service" hint={needsVersion ? 'Source maps and mappings match crashes by service and version.' : undefined}>
              <Input value={meta.service} list="mobile-symbol-services" placeholder="acme-shop" mono onChange={(e) => set('service', e.target.value)} />
              <datalist id="mobile-symbol-services">
                {services.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
            <Field label="Version">
              <Input value={meta.version} placeholder="4.2.0" mono onChange={(e) => set('version', e.target.value)} />
            </Field>
            <Field label="Build">
              <Input value={meta.build} placeholder="420" mono onChange={(e) => set('build', e.target.value)} />
            </Field>
            {meta.kind === 'sourcemap' && (
              <Field label="Platform" hint="React Native bundles differ per platform.">
                <Select
                  value={meta.platform}
                  onChange={(e) => set('platform', e.target.value)}
                  placeholder="Any"
                  options={[
                    { value: 'ios', label: 'iOS' },
                    { value: 'android', label: 'Android' },
                  ]}
                />
              </Field>
            )}
            {meta.kind === 'r8' && (
              <Field label="Mapping id" hint="Optional: the R8 map id or build id the SDK reports.">
                <Input value={meta.debugId} mono onChange={(e) => set('debugId', e.target.value)} />
              </Field>
            )}
          </FormGrid>
        </form>
      )}
    </Modal>
  );
}

function UploadResult({ result }: { result: SymbolUploadResult }) {
  const r = result.resymbolication;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-sm text-emerald-300">
        <CheckCircle2 className="size-4" />
        Stored {result.files.length} file{result.files.length === 1 ? '' : 's'}
        {result.replaced ? `, replacing ${result.replaced} earlier upload${result.replaced === 1 ? '' : 's'}` : ''}.
      </div>
      <ul className="divide-y divide-zinc-800/80 rounded-lg border border-zinc-800/80">
        {result.files.map((f) => (
          <li key={f.id} className="flex items-center gap-3 px-3 py-2 text-xs">
            <Badge tone={KIND_TONES[f.kind]}>{SYMBOL_KIND_LABELS[f.kind]}</Badge>
            <span className="min-w-0 flex-1 truncate font-mono text-zinc-200">{f.name ?? '—'}</span>
            {f.arch && <span className="text-zinc-500">{f.arch}</span>}
            {f.debugId && (
              <span className="max-w-48 truncate font-mono text-zinc-500" title={f.debugId}>
                {f.debugId}
              </span>
            )}
            <span className="text-zinc-500">{summaryText(f)}</span>
          </li>
        ))}
      </ul>
      <div className={clsx('flex items-start gap-2 rounded-lg border px-3 py-2 text-xs', r.updated ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-200' : 'border-zinc-800 text-zinc-400')}>
        {r.updated ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" /> : <FileWarning className="mt-0.5 size-3.5 shrink-0" />}
        <span>
          {r.matched
            ? `Re-symbolicated ${r.updated} of ${r.matched} recent crash${r.matched === 1 ? '' : 'es'} that needed these symbols${r.regrouped ? `; ${r.regrouped} moved to a better grouped issue` : ''}.`
            : 'No recent crashes were waiting for these symbols. New crashes will use them.'}
          {r.pending ? ' More crashes are being processed in the background.' : ''}
        </span>
      </div>
    </div>
  );
}
