import clsx from 'clsx';
import { BookOpen, Braces, ChevronDown, ChevronRight, Download, FileCode2, PencilLine, SquareTerminal } from 'lucide-react';
import { useMemo, useState } from 'react';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { RoleBadge } from '../../components/status';
import { Badge, Button, ExternalA, type BadgeTone } from '../../components/ui';
import { useCliInfo, useKinds, useOpenApi, type KindInfo, type OpenApiDoc, type OpenApiOperation, type Role } from './api';
import { sendToEditor } from './Editor';
import { KindIcon, Section, useGoToTab, useParam } from './parts';
import { toYaml } from './yaml';

const origin = () => window.location.origin;
const schemaUrl = (file: string) => `${origin()}/api/v1/gitops/schema/${file}.json`;

// ------------------------------------------------------------------ kinds

function KindDetail({ kind, onSelect }: { kind: KindInfo; onSelect: (k: string) => void }) {
  const goTo = useGoToTab();
  const example = useMemo(() => toYaml([kind.example]), [kind]);
  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-wrap items-start gap-3">
        <span className="flex size-9 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900">
          <KindIcon kind={kind.kind} className="size-4.5 text-zinc-300" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-zinc-100">{kind.kind}</h3>
            <Badge tone="neutral">{kind.category}</Badge>
            <code className="text-[11px] text-zinc-500">
              {kind.apiVersion} · {kind.plural}
            </code>
          </div>
          <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-zinc-400">{kind.description}</p>
        </div>
      </div>

      <dl className="grid gap-x-6 gap-y-3 text-xs sm:grid-cols-2 xl:grid-cols-4">
        <div>
          <dt className="mb-1 text-zinc-500">Read and export</dt>
          <dd>
            <RoleBadge role={kind.readRole} />
          </dd>
        </div>
        <div>
          <dt className="mb-1 text-zinc-500">Create, change and delete</dt>
          <dd>
            <RoleBadge role={kind.writeRole} />
          </dd>
        </div>
        <div>
          <dt className="mb-1 text-zinc-500">Depends on</dt>
          <dd className="flex flex-wrap gap-1">
            {kind.dependsOn.length === 0 ? (
              <span className="text-zinc-600">Nothing</span>
            ) : (
              kind.dependsOn.map((d) => (
                <button key={d} type="button" onClick={() => onSelect(d)} className="cursor-pointer rounded bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-accent-300 hover:bg-zinc-800">
                  {d}
                </button>
              ))
            )}
          </dd>
        </div>
        <div>
          <dt className="mb-1 text-zinc-500">Can't change after creation</dt>
          <dd className="flex flex-wrap gap-1">
            {kind.immutable.length === 0 ? (
              <span className="text-zinc-600">Nothing</span>
            ) : (
              kind.immutable.map((f) => (
                <code key={f} className="rounded bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {f}
                </code>
              ))
            )}
          </dd>
        </div>
      </dl>

      <Section
        title="Example"
        actions={
          <Button
            size="xs"
            variant="ghost"
            icon={<PencilLine />}
            onClick={() => {
              sendToEditor(example);
              goTo('editor');
            }}
          >
            Open in editor
          </Button>
        }
      >
        <CodeBlock code={example} />
      </Section>

      <Section title="JSON Schema">
        <div className="space-y-2 text-xs text-zinc-400">
          <p>
            Editors that use the YAML language server validate and complete documents when a file starts with a schema comment. The schema for every
            kind is also built into <code className="text-zinc-300">opsvornctl validate</code>.
          </p>
          <CodeBlock code={`# yaml-language-server: $schema=${schemaUrl('all')}`} />
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <ExternalA href={schemaUrl(kind.kind)}>{kind.kind}.json</ExternalA>
            <ExternalA href={schemaUrl('all')}>all.json (every kind)</ExternalA>
          </div>
        </div>
      </Section>
      <p className="text-[11px] text-zinc-600">
        Documents are matched to resources by <code>metadata.name</code>
        {kind.nameField !== 'name' && (
          <>
            , which becomes the <code>{kind.nameField}</code> of the {kind.kind.toLowerCase()}
          </>
        )}
        . {kind.managed > 0 ? `${kind.managed} ${kind.kind} resource${kind.managed === 1 ? ' is' : 's are'} managed by code.` : ''}
      </p>
    </div>
  );
}

function KindsReference() {
  const q = useKinds();
  const [selected, setSelected] = useParam('kind');
  const [search, setSearch] = useState('');
  const kinds = q.data?.kinds ?? [];
  const groups = useMemo(() => {
    const term = search.trim().toLowerCase();
    const m = new Map<string, KindInfo[]>();
    for (const k of kinds) {
      if (term && !`${k.kind} ${k.plural} ${k.category} ${k.description}`.toLowerCase().includes(term)) continue;
      const list = m.get(k.category) ?? [];
      list.push(k);
      m.set(k.category, list);
    }
    return [...m.entries()];
  }, [kinds, search]);

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const current = kinds.find((k) => k.kind.toLowerCase() === selected.toLowerCase()) ?? kinds[0];
  if (!current) return <EmptyState icon={<FileCode2 />} title="No resource kinds" />;

  return (
    <div className="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <nav className="space-y-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Find a kind" className="max-w-full" />
        {groups.length === 0 && <p className="px-2 text-xs text-zinc-500">No kind matches.</p>}
        {groups.map(([category, list]) => (
          <div key={category}>
            <div className="px-2 pb-1 text-[10.5px] font-semibold tracking-wide text-zinc-500 uppercase">{category}</div>
            {list.map((k) => (
              <button
                key={k.kind}
                type="button"
                onClick={() => setSelected(k.kind)}
                className={clsx(
                  'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]',
                  k.kind === current.kind ? 'bg-zinc-800/80 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200',
                )}
              >
                <KindIcon kind={k.kind} />
                <span className="flex-1 truncate">{k.kind}</span>
                {k.managed > 0 && <span className="tabular text-[11px] text-zinc-500">{k.managed}</span>}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <KindDetail kind={current} onSelect={setSelected} />
    </div>
  );
}

// ------------------------------------------------------------------ API

const METHOD_TONES: Record<string, BadgeTone> = { get: 'sky', post: 'emerald', put: 'amber', patch: 'amber', delete: 'rose', options: 'neutral' };

interface Operation {
  method: string;
  path: string;
  tag: string;
  op: OpenApiOperation;
}

function operationsOf(doc: OpenApiDoc): Operation[] {
  const out: Operation[] = [];
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries(methods)) out.push({ method, path, tag: op.tags?.[0] ?? 'api', op });
  }
  return out;
}

function RoleChip({ role }: { role: string | undefined }) {
  if (role === 'viewer' || role === 'responder' || role === 'admin') return <RoleBadge role={role as Role} />;
  if (role === 'owner') return <Badge tone="violet">Owner</Badge>;
  return <Badge tone="slate">Public</Badge>;
}

const MAX_SCHEMA = 6000;

function schemaText(schema: unknown): string {
  const text = JSON.stringify(schema, null, 2) ?? '';
  return text.length > MAX_SCHEMA ? `${text.slice(0, MAX_SCHEMA)}\n… (truncated; download openapi.json for the full schema)` : text;
}

function OperationRow({ o }: { o: Operation }) {
  const [open, setOpen] = useState(false);
  const body = o.op.requestBody?.content ? Object.entries(o.op.requestBody.content)[0] : undefined;
  const params = o.op.parameters ?? [];
  const hasDetail = params.length > 0 || !!body || !!o.op.description;
  return (
    <div className="border-b border-zinc-800/70 last:border-b-0">
      <button
        type="button"
        onClick={() => hasDetail && setOpen((v) => !v)}
        className={clsx('flex w-full items-center gap-3 px-3 py-2 text-left', hasDetail ? 'cursor-pointer hover:bg-zinc-900/60' : 'cursor-default')}
        aria-expanded={hasDetail ? open : undefined}
      >
        <span className="w-3.5 text-zinc-600">{hasDetail && (open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />)}</span>
        <Badge tone={METHOD_TONES[o.method] ?? 'neutral'} className="w-15 justify-center font-mono uppercase">
          {o.method}
        </Badge>
        <code className="min-w-0 flex-1 truncate text-[12.5px] text-zinc-200" title={o.path}>
          {o.path}
        </code>
        <span className="hidden max-w-[40%] truncate text-xs text-zinc-500 md:block" title={o.op.summary}>
          {o.op.summary}
        </span>
        <RoleChip role={o.op['x-opsvorn-role']} />
      </button>
      {open && (
        <div className="space-y-3 bg-zinc-950/40 px-10 pt-1 pb-4 text-xs">
          {o.op.summary && <p className="text-zinc-300 md:hidden">{o.op.summary}</p>}
          {o.op.description && <p className="max-w-3xl leading-relaxed text-zinc-400">{o.op.description}</p>}
          {params.length > 0 && (
            <table className="w-full max-w-3xl text-left">
              <thead className="text-[11px] text-zinc-500">
                <tr>
                  <th className="py-1 pr-4 font-medium">Parameter</th>
                  <th className="py-1 pr-4 font-medium">In</th>
                  <th className="py-1 pr-4 font-medium">Type</th>
                  <th className="py-1 font-medium">Description</th>
                </tr>
              </thead>
              <tbody>
                {params.map((p) => {
                  const s = (p.schema ?? {}) as { type?: unknown; enum?: unknown[] };
                  const type = Array.isArray(s.enum) ? s.enum.map(String).join(' | ') : Array.isArray(s.type) ? s.type.join(' | ') : String(s.type ?? 'any');
                  return (
                    <tr key={`${p.in}:${p.name}`} className="border-t border-zinc-800/60 align-top">
                      <td className="py-1 pr-4 font-mono text-zinc-200">
                        {p.name}
                        {p.required && <span className="text-rose-300">*</span>}
                      </td>
                      <td className="py-1 pr-4 text-zinc-500">{p.in}</td>
                      <td className="py-1 pr-4 font-mono text-zinc-400">{type}</td>
                      <td className="py-1 text-zinc-400">{p.description ?? ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {body && <CodeBlock label={`Request body (${body[0]})`} code={schemaText(body[1].schema ?? {})} className="max-w-3xl [&_pre]:max-h-80" />}
        </div>
      )}
    </div>
  );
}

function ApiReference() {
  const q = useOpenApi();
  const [tag, setTag] = useParam('tag', 'gitops');
  const [search, setSearch] = useState('');
  const ops = useMemo(() => (q.data ? operationsOf(q.data) : []), [q.data]);
  const tags = useMemo(() => {
    const m = new Map<string, number>();
    for (const o of ops) m.set(o.tag, (m.get(o.tag) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [ops]);

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const term = search.trim().toLowerCase();
  const shown = term
    ? ops.filter((o) => `${o.method} ${o.path} ${o.op.summary ?? ''} ${o.tag}`.toLowerCase().includes(term)).slice(0, 200)
    : ops.filter((o) => o.tag === tag);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="max-w-3xl text-xs leading-relaxed text-zinc-500">
          {q.data?.info.title} {q.data?.info.version}: {ops.length} operations generated from the running server. Authenticate with an API key (
          <code className="text-zinc-400">Authorization: Bearer vgl_…</code>, created under Profile → API keys). The badge on each route is the minimum role it
          needs.
        </p>
        <ExternalA href="/api/v1/openapi.json" className="ml-auto inline-flex items-center gap-1 text-xs">
          <Download className="size-3.5" />
          openapi.json
        </ExternalA>
      </div>
      <div className="grid gap-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav className="space-y-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search every route" className="max-w-full" />
          <div className="max-h-[60vh] overflow-y-auto">
            {tags.map(([t, n]) => (
              <button
                key={t}
                type="button"
                onClick={() => {
                  setSearch('');
                  setTag(t);
                }}
                className={clsx(
                  'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left font-mono text-[12px]',
                  !term && t === tag ? 'bg-zinc-800/80 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200',
                )}
              >
                <span className="flex-1 truncate">{t}</span>
                <span className="tabular text-[11px] text-zinc-600">{n}</span>
              </button>
            ))}
          </div>
        </nav>
        <div className="min-w-0">
          {shown.length === 0 ? (
            <EmptyState compact icon={<Braces />} title={term ? 'No route matches' : 'No routes in this group'} />
          ) : (
            <div className="overflow-hidden rounded-lg border border-zinc-800">
              {shown.map((o) => (
                <OperationRow key={`${o.method} ${o.path}`} o={o} />
              ))}
            </div>
          )}
          {term && shown.length === 200 && <p className="mt-2 text-[11px] text-zinc-500">Showing the first 200 matches.</p>}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ CLI

function CliReference() {
  const q = useCliInfo();
  const base = origin();
  const cliBase = `${base}/api/v1/gitops/cli`;
  const files = [`${cliBase}/opsvornctl.mjs`, `${cliBase}/schema.json`];
  const install = [...files.map((f) => `curl -fsSLO ${f}`), `node opsvornctl.mjs login --url ${base}`].join(' && \\\n');
  const quickStart = [
    `node opsvornctl.mjs login --url ${base}`,
    'node opsvornctl.mjs export -d opsvorn   # one file per kind',
    'node opsvornctl.mjs validate opsvorn    # offline: YAML, schema, names',
    'node opsvornctl.mjs plan opsvorn        # what applying would change',
    'node opsvornctl.mjs apply opsvorn       # asks first; --yes in CI',
    'node opsvornctl.mjs drift               # edits made outside code',
  ].join('\n');
  const addAction = `mkdir -p .github/actions/opsvorn-config\ncurl -fsSL ${base}/install/gitops-action.tgz \\\n  | tar -xz -C .github/actions/opsvorn-config`;
  const action = [
    '- uses: actions/checkout@v4',
    '- uses: ./.github/actions/opsvorn-config',
    '  with:',
    '    path: opsvorn',
    '    url: ${{ vars.OPSVORN_URL }}',
    '    token: ${{ secrets.OPSVORN_TOKEN }}',
    '    prune: true',
  ].join('\n');

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <div className="space-y-5">
        <Section title="Install opsvornctl">
          {q.isLoading ? (
            <LoadingState />
          ) : q.error ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : q.data ? (
            <div className="space-y-2 text-xs text-zinc-400">
              <p>
                opsvornctl {q.data.version} is a single file with no dependencies. It needs Node.js {q.data.node}. Logging in asks for your email and password
                once and stores an API key for this machine.
              </p>
              <CodeBlock code={install} />
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {files.map((f) => (
                  <ExternalA key={f} href={f}>
                    {f.split('/').pop()}
                  </ExternalA>
                ))}
              </div>
            </div>
          ) : null}
        </Section>
        <Section title="Quick start">
          <CodeBlock code={quickStart} />
        </Section>
        <Section title="Commands">
          <div className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
            {[
              ['validate, diff, plan, apply', 'Check and apply files'],
              ['export, get, delete', 'Read and remove resources'],
              ['drift, sources, sync, plans', 'Watch Git sources and drift'],
              ['secrets', 'Stored secrets (admins)'],
              ['import grafana, prometheus, datadog, dynatrace, newrelic, splunk or uptime-kuma', 'Convert other tools'],
              ['kinds, schema', 'Resource kinds and JSON Schema'],
              ['iac-scan', 'Scan Terraform and Kubernetes files'],
              ['login, logout, whoami, profiles', 'Servers and credentials'],
            ].map(([cmd, what]) => (
              <div key={cmd} className="min-w-0">
                <code className="text-zinc-200">{cmd}</code>
                <div className="text-zinc-500">{what}</div>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[11px] text-zinc-500">
            <code className="text-zinc-400">node opsvornctl.mjs help COMMAND</code> shows every flag. In CI, set <code className="text-zinc-400">OPSVORN_URL</code>{' '}
            and <code className="text-zinc-400">OPSVORN_TOKEN</code> instead of logging in.
          </p>
        </Section>
      </div>
      <div className="space-y-5">
        <Section title="GitHub Actions">
          <div className="space-y-2 text-xs leading-relaxed text-zinc-400">
            <p>
              Pull requests get the plan as a comment, and merges to the default branch apply it. Each run shows up under Plans with its commit and author.
            </p>
            <p>First add the action to your repository and commit it. It contains a complete example workflow, workflow.yml:</p>
            <CodeBlock code={addAction} />
            <p>Then use it in a workflow:</p>
            <CodeBlock code={action} />
            <p>
              Add the repository secret <code className="text-zinc-300">OPSVORN_TOKEN</code> (an API key; role responder to apply) and the variable{' '}
              <code className="text-zinc-300">OPSVORN_URL</code>:
            </p>
            <CopyField value={base} />
          </div>
        </Section>
        <Section title="Other ways in">
          <ul className="space-y-2 text-xs leading-relaxed text-zinc-400">
            <li>
              <span className="text-zinc-200">Git sources</span> pull a repository on a schedule or on a push webhook and apply it, or wait for approval.
            </li>
            <li>
              <span className="text-zinc-200">The REST API</span>: <code className="text-zinc-300">POST /api/v1/gitops/plan</code> and{' '}
              <code className="text-zinc-300">/apply</code> take YAML or JSON documents, with the same options as the CLI.
            </li>
            <li>
              <span className="text-zinc-200">Terraform and other tools</span> can call the same API, or render YAML and run{' '}
              <code className="text-zinc-300">opsvornctl apply</code>.
            </li>
          </ul>
        </Section>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ tab

export function ReferenceTab() {
  const [ref, setRef] = useParam('ref', 'kinds');
  const view = ref === 'api' || ref === 'cli' ? ref : 'kinds';
  return (
    <div className="space-y-5">
      <SegmentedControl
        value={view}
        onChange={(v) => setRef(v)}
        options={[
          { value: 'kinds', label: 'Resource kinds', icon: <BookOpen /> },
          { value: 'api', label: 'REST API', icon: <Braces /> },
          { value: 'cli', label: 'CLI and CI', icon: <SquareTerminal /> },
        ]}
      />
      {view === 'kinds' ? <KindsReference /> : view === 'api' ? <ApiReference /> : <CliReference />}
    </div>
  );
}
