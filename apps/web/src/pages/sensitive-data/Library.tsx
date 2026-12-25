// Library tab: ready-made patterns grouped by category, with what each finds and how it is handled.
import { SDS_CATEGORIES, SDS_LIBRARY, type SdsCategory, type SdsLibraryEntry, type SdsRuleInfo } from '@shared/pipelines';
import { BookOpen, CheckCircle2, Plus, ShieldCheck } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useSdsRules } from './api';
import { ActionBadge, actionDetail, LibraryExample, SdsHeader } from './common';

type CategoryFilter = 'all' | SdsCategory;

export function LibraryTab() {
  useDocumentTitle('Sensitive data library');
  const admin = useCan('admin');
  const rules = useSdsRules();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');

  const byLibrary = useMemo(() => {
    const out = new Map<string, SdsRuleInfo[]>();
    for (const r of rules.data ?? []) if (r.libraryId) out.set(r.libraryId, [...(out.get(r.libraryId) ?? []), r]);
    return out;
  }, [rules.data]);

  const needle = search.trim().toLowerCase();
  const matches = (e: SdsLibraryEntry) =>
    !needle || [e.name, e.description, e.category, e.id, ...(e.keywords ?? [])].some((s) => s.toLowerCase().includes(needle));
  const visible = SDS_LIBRARY.filter((e) => (category === 'all' || e.category === category) && matches(e));
  const inUse = SDS_LIBRARY.filter((e) => byLibrary.has(e.id)).length;

  return (
    <>
      <SdsHeader tab="library" />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SegmentedControl<CategoryFilter>
          value={category}
          onChange={setCategory}
          options={[
            { value: 'all', label: 'All', count: SDS_LIBRARY.length },
            ...SDS_CATEGORIES.map((c) => ({ value: c, label: c, count: SDS_LIBRARY.filter((e) => e.category === c).length })),
          ]}
        />
        <SearchInput value={search} onChange={setSearch} placeholder="Search patterns" className="sm:w-64" />
        <span className="ml-auto flex items-center gap-1.5 text-xs text-zinc-500">
          <ShieldCheck className="size-3.5" />
          {inUse} of {SDS_LIBRARY.length} patterns in use
        </span>
      </div>
      {visible.length === 0 ? (
        <Card>
          <EmptyState compact icon={<BookOpen />} title="No patterns match" description="Try another word, or write a custom rule with your own regular expression." />
        </Card>
      ) : (
        <div className="flex flex-col gap-6">
          {SDS_CATEGORIES.map((c) => {
            const entries = visible.filter((e) => e.category === c);
            if (!entries.length) return null;
            return (
              <section key={c}>
                <h2 className="mb-2 px-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                  {c} · {entries.length}
                </h2>
                <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
                  {entries.map((e) => (
                    <LibraryCard key={e.id} entry={e} rules={byLibrary.get(e.id) ?? []} admin={admin} />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

function LibraryCard({ entry, rules, admin }: { entry: SdsLibraryEntry; rules: SdsRuleInfo[]; admin: boolean }) {
  const used = rules.length > 0;
  return (
    <Card className="flex flex-col p-4" data-library-entry={entry.id}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">{entry.name}</h3>
          <p className="mt-1 text-xs leading-relaxed text-zinc-400">{entry.description}</p>
        </div>
        {used && (
          <Badge tone="emerald" icon={<CheckCircle2 />} title={rules.map((r) => r.name).join(', ')}>
            In use
          </Badge>
        )}
      </div>
      <LibraryExample entry={entry} className="mt-3" />
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <ActionBadge action={entry.defaultAction} />
        <span className="mr-1 font-mono text-[11px] text-zinc-500">{actionDetail({ action: entry.defaultAction, replacement: entry.defaultReplacement, maskKeep: 4 })}</span>
        {entry.validation && (
          <Badge icon={<CheckCircle2 />} title="Matches must also pass this check">
            {entry.validation}
          </Badge>
        )}
        {entry.keywordsRequired && (
          <Badge tone="amber" title={`Counts only near: ${(entry.keywords ?? []).join(', ')}`}>
            Needs a keyword nearby
          </Badge>
        )}
      </div>
      <div className="flex-1" />
      <div className="mt-4 flex items-center justify-between gap-2 border-t border-zinc-800/70 pt-3">
        <div className="min-w-0 truncate text-xs text-zinc-500">
          {used ? (
            <>
              Used by{' '}
              {rules.map((r, i) => (
                <Fragment key={r.id}>
                  {i > 0 && ', '}
                  <Link to={`/sensitive-data/rules/${r.id}`} className="text-zinc-300 hover:text-accent-200">
                    {r.name}
                  </Link>
                </Fragment>
              ))}
            </>
          ) : (
            'Not used yet'
          )}
        </div>
        {admin && (
          <ButtonLink to={`/sensitive-data/rules/new?library=${entry.id}`} size="xs" variant={used ? 'ghost' : 'secondary'} icon={<Plus />} className="shrink-0">
            {used ? 'Add another' : 'Add rule'}
          </ButtonLink>
        )}
      </div>
    </Card>
  );
}
