import { clsx } from 'clsx';
import { ArrowRight, ChevronDown, ChevronRight, Globe, Route, ShieldCheck } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { POSTURE_SEVERITIES, type AttackPath, type AttackPathNode, type PostureSeverity } from '@shared/posture';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Card, Spinner } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useAttackPaths, useFinding } from './api';
import { BASE, CspmHeader, PROVIDER_META, SEVERITY_META, SeverityBadge } from './parts';

type SeverityView = 'all' | PostureSeverity;

/** Paths are keyed `<kind>:<subject resource id>`; the subject is the resource the path is about. */
const subjectOf = (p: AttackPath) => p.id.slice(p.kind.length + 1);
const kindLabel = (p: AttackPath) => p.title.split(': ')[0] ?? p.kind;

export default function AttackPaths() {
  useDocumentTitle('Attack paths · Cloud security');
  const paths = useAttackPaths();
  return (
    <>
      <CspmHeader section="attack-paths" />
      <p className="-mt-2 mb-4 max-w-3xl text-[13px] text-zinc-500">
        Attack paths chain individual misconfigurations into a route an attacker could take, such as an internet-exposed workload whose identity is an administrator. Fixing any finding on a path breaks it.
      </p>
      {paths.isLoading ? (
        <LoadingState />
      ) : paths.error ? (
        <ErrorState error={paths.error} onRetry={() => void paths.refetch()} />
      ) : (
        <PathList paths={paths.data ?? []} />
      )}
    </>
  );
}

function PathList({ paths }: { paths: AttackPath[] }) {
  const [severity, setSeverity] = useState<SeverityView>('all');
  const [search, setSearch] = useState('');
  const counts = useMemo(() => {
    const c: Partial<Record<PostureSeverity, number>> = {};
    for (const p of paths) c[p.severity] = (c[p.severity] ?? 0) + 1;
    return c;
  }, [paths]);
  if (!paths.length) {
    return (
      <EmptyState
        icon={<ShieldCheck />}
        title="No attack paths"
        description="No combination of exposure, privilege and sensitive data was found in the scanned accounts. Paths appear here as soon as a scan finds one."
      />
    );
  }
  const needle = search.trim().toLowerCase();
  const shown = paths.filter(
    (p) =>
      (severity === 'all' || p.severity === severity) &&
      (!needle || p.title.toLowerCase().includes(needle) || p.nodes.some((n) => n.name.toLowerCase().includes(needle))),
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl<SeverityView>
          size="sm"
          value={severity}
          onChange={setSeverity}
          options={[
            { value: 'all', label: 'All', count: paths.length },
            ...POSTURE_SEVERITIES.filter((s) => counts[s]).map((s) => ({ value: s, label: SEVERITY_META[s].label, count: counts[s] })),
          ]}
        />
        <SearchInput value={search} onChange={setSearch} placeholder="Search paths and resources…" className="ml-auto sm:w-64" />
      </div>
      {shown.length ? (
        shown.map((p) => <PathCard key={p.id} path={p} />)
      ) : (
        <EmptyState compact icon={<Route />} title="No matching paths" description="Try another severity or search." />
      )}
    </div>
  );
}

function PathCard({ path }: { path: AttackPath }) {
  const [open, setOpen] = useState(false);
  const subject = path.nodes.find((n) => n.id === subjectOf(path));
  return (
    <Card className="overflow-hidden">
      <div className="flex">
        <div className={clsx('w-1 shrink-0', SEVERITY_META[path.severity].dot)} />
        <div className="min-w-0 flex-1 p-4">
          <div className="flex flex-wrap items-start gap-2">
            <SeverityBadge severity={path.severity} />
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold text-zinc-100">{kindLabel(path)}</div>
              <p className="mt-0.5 text-[13px] leading-relaxed text-zinc-400">{path.description}</p>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-stretch gap-y-2">
            {path.nodes.map((n, i) => (
              <div key={`${n.id ?? n.name}-${i}`} className="flex items-center">
                {i > 0 && (
                  <div className="flex flex-col items-center px-2 text-[10px] uppercase tracking-wide text-zinc-500">
                    <span>{path.edges[i - 1] ?? ''}</span>
                    <ArrowRight className="size-3.5 text-zinc-600" />
                  </div>
                )}
                <NodeChip node={n} subject={n === subject} />
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
            <button type="button" onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-200">
              {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              {path.findingIds.length ? `${pluralize(path.findingIds.length, 'open finding')} on this path` : 'No open findings on this path'}
            </button>
            {subject?.id && (
              <Link to={`${BASE}/findings?resource=${encodeURIComponent(subject.id)}`} className="text-indigo-300 hover:underline">
                Findings on {subject.name}
              </Link>
            )}
          </div>
          {open && path.findingIds.length > 0 && (
            <ul className="mt-2 divide-y divide-zinc-800/60 rounded-md border border-zinc-800/70 bg-zinc-950/40">
              {path.findingIds.map((id) => (
                <PathFinding key={id} id={id} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}

function NodeChip({ node, subject }: { node: AttackPathNode; subject: boolean }) {
  const body = (
    <div
      className={clsx(
        'flex min-w-0 max-w-[16rem] items-center gap-2 rounded-md border px-2.5 py-1.5',
        subject ? 'border-rose-500/40 bg-rose-500/5' : 'border-zinc-800 bg-zinc-900/60',
        node.id && 'transition-colors hover:border-zinc-600',
      )}
    >
      {node.type === 'internet' ? (
        <Globe className="size-4 shrink-0 text-sky-300" />
      ) : (
        <span className="size-2 shrink-0 rounded-full" style={{ background: node.id ? PROVIDER_META[node.provider].color : '#71717a' }} />
      )}
      <div className="min-w-0">
        <div className="truncate text-[13px] font-medium text-zinc-100" title={node.name}>
          {node.name}
        </div>
        <div className="truncate text-[11px] text-zinc-500">{node.label}</div>
      </div>
    </div>
  );
  return node.id ? <Link to={`${BASE}/inventory/${node.id}`}>{body}</Link> : body;
}

function PathFinding({ id }: { id: string }) {
  const finding = useFinding(id);
  const f = finding.data;
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      {f ? (
        <>
          <SeverityBadge severity={f.severity} className="w-[74px] justify-center" />
          <Link to={`${BASE}/findings/${id}`} className="min-w-0 flex-1 truncate text-[13px] text-zinc-200 hover:underline">
            {f.ruleTitle}
          </Link>
          <span className="truncate text-xs text-zinc-500">{f.resource.name}</span>
        </>
      ) : finding.error ? (
        <span className="text-xs text-zinc-500">This finding is no longer available.</span>
      ) : (
        <Spinner className="size-3.5" />
      )}
    </li>
  );
}
