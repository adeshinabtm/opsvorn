import { matchesTagQuery, type ExecutionRule, type SyntheticSuite, type SyntheticTestSummary, type TestOverrides } from '@shared/synthetics';
import { clsx } from 'clsx';
import { Layers, Pencil, Play, Plus, Tags, Terminal, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { Field, FormSection, Input, MultiSelect, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { StatusPill } from '../../components/status';
import { Badge, Button, Card, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { MonitorStatus } from '../../lib/types';
import { syntheticsApi, useSuite, useSuites, useSyntheticsOverview, type SuiteDetail } from './api';
import { batchTitle, BatchStatusBadge, CiMetaLine, CountsBar, SyntheticsNav, TestTypeIcon } from './common';
import { cleanOverrides, OverridesCard, OverridesEditor } from './overrides';
import { isMobileTestType } from './mobile';

const RULES: Array<{ value: ExecutionRule; label: string }> = [
  { value: 'blocking', label: 'Blocking' },
  { value: 'non_blocking', label: 'Non-blocking' },
  { value: 'skipped', label: 'Skipped' },
];

export function RuleBadge({ rule }: { rule: ExecutionRule }) {
  if (rule === 'non_blocking') return <Badge tone="amber">Non-blocking</Badge>;
  if (rule === 'skipped') return <Badge tone="slate">Skipped</Badge>;
  return <Badge tone="sky">Blocking</Badge>;
}

export default function SyntheticSuites() {
  useDocumentTitle('Test suites');
  const canEdit = useCan('responder');
  const suites = useSuites();
  const [params, setParams] = useSearchParams();
  const selected = params.get('suite');
  const [editing, setEditing] = useState<SyntheticSuite | 'new' | null>(null);
  const select = (id: string | null) => setParams(id ? { suite: id } : {}, { replace: true });

  useEffect(() => {
    const first = suites.data?.[0];
    if (!selected && first) setParams({ suite: first.id }, { replace: true });
  }, [selected, suites.data, setParams]);

  return (
    <div>
      <PageHeader
        title="Test suites"
        icon={<Layers />}
        description="Group tests by tag query or by hand, decide which failures block a merge, and run them together from CI or from here."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New suite
            </Button>
          )
        }
      />
      <SyntheticsNav />
      <QueryState query={suites}>
        {(list) =>
          list.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Layers />}
                title="No suites yet"
                description="A suite selects tests with a tag query like “checkout env:prod -wip” or by name, sets per-test blocking rules and shared overrides, and runs in CI with --suite."
                action={
                  canEdit ? (
                    <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                      New suite
                    </Button>
                  ) : undefined
                }
              />
            </Card>
          ) : (
            <div className="grid gap-5 lg:grid-cols-[320px_minmax(0,1fr)]">
              <Card className="h-fit overflow-hidden">
                <ul className="divide-y divide-zinc-800/60">
                  {list.map((s) => (
                    <li key={s.id}>
                      <button
                        type="button"
                        onClick={() => select(s.id)}
                        className={clsx('w-full cursor-pointer px-4 py-3 text-left transition-colors hover:bg-zinc-800/30', selected === s.id && 'bg-zinc-800/50 shadow-[inset_2px_0_0] shadow-accent-500')}
                      >
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-100">{s.name}</span>
                          {s.lastBatch && <BatchStatusBadge status={s.lastBatch.status} />}
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-xs text-zinc-500">
                          <span>
                            {s.testCount} test{s.testCount === 1 ? '' : 's'}
                          </span>
                          {s.selector.tagQuery && <span className="truncate font-mono text-[11px] text-zinc-400">{s.selector.tagQuery}</span>}
                          {s.lastBatch && (
                            <span className="ml-auto shrink-0">
                              <RelativeTime value={s.lastBatch.createdAt} />
                            </span>
                          )}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              </Card>
              {selected && list.some((s) => s.id === selected) ? (
                <SuitePanel id={selected} canEdit={canEdit} onEdit={setEditing} onDeleted={() => select(null)} />
              ) : (
                <Card>
                  <EmptyState compact icon={<Layers />} title="Select a suite" />
                </Card>
              )}
            </div>
          )
        }
      </QueryState>
      {editing && (
        <SuiteEditor
          suite={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(s) => {
            setEditing(null);
            select(s.id);
          }}
        />
      )}
    </div>
  );
}

function SuitePanel({ id, canEdit, onEdit, onDeleted }: { id: string; canEdit: boolean; onEdit: (s: SyntheticSuite) => void; onDeleted: () => void }) {
  const detail = useSuite(id);
  return <QueryState query={detail}>{(data) => <SuiteView data={data} canEdit={canEdit} onEdit={onEdit} onDeleted={onDeleted} loading={detail.isPlaceholderData} />}</QueryState>;
}

function SuiteView({ data, canEdit, onEdit, onDeleted, loading }: { data: SuiteDetail; canEdit: boolean; onEdit: (s: SyntheticSuite) => void; onDeleted: () => void; loading: boolean }) {
  const { suite, tests, batches } = data;
  const navigate = useNavigate();
  const run = useAction(() => syntheticsApi.runSuite(suite.id), {
    invalidate: [['synthetics']],
    onSuccess: (res) => {
      if (res.skipped.length) toast.info(`Skipped ${res.skipped.length}: ${res.skipped.slice(0, 3).join(', ')}${res.skipped.length > 3 ? '…' : ''}`);
      navigate(`/synthetics/ci/${res.batch.id}`);
    },
  });
  const remove = useAction(() => syntheticsApi.deleteSuite(suite.id), { invalidate: [['synthetics', 'suites']], success: 'Suite deleted', onSuccess: onDeleted });
  const runnable = tests.filter((t) => t.rule !== 'skipped').length;

  return (
    <div className={clsx('min-w-0 space-y-5 transition-opacity', loading && 'opacity-60')}>
      <Card className="p-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 grow basis-64">
            <h2 className="text-base font-semibold text-zinc-50">{suite.name}</h2>
            {suite.description && <p className="mt-1 text-[13px] text-zinc-400">{suite.description}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              {suite.selector.tagQuery && (
                <Badge tone="slate" icon={<Tags />} className="font-mono">
                  {suite.selector.tagQuery}
                </Badge>
              )}
              {(suite.selector.testIds?.length ?? 0) > 0 && <Badge tone="slate">+ {suite.selector.testIds!.length} picked</Badge>}
              <span>
                {runnable} of {tests.length} test{tests.length === 1 ? '' : 's'} run
              </span>
            </div>
          </div>
          {canEdit && (
            <div className="flex items-center gap-2">
              <Button
                icon={<Trash2 />}
                variant="ghost"
                onClick={async () => {
                  if (await confirmDialog({ title: `Delete ${suite.name}?`, message: 'Its past batches stay in CI batches.', confirmLabel: 'Delete', danger: true })) remove.mutate();
                }}
              >
                Delete
              </Button>
              <Button icon={<Pencil />} onClick={() => onEdit(suite)}>
                Edit
              </Button>
              <Button variant="primary" icon={<Play />} loading={run.isPending} disabled={!runnable} onClick={() => run.mutate()}>
                Run suite
              </Button>
            </div>
          )}
        </div>
      </Card>

      <SectionCard title="Tests" description="Blocking failures fail the batch (and the pipeline); non-blocking ones are reported only." bodyClassName="p-0">
        {tests.length ? (
          <ul className="@container divide-y divide-zinc-800/60">
            {tests.map((t) => (
              <li key={t.id} className="flex items-center gap-3 px-4 py-2.5">
                <TestTypeIcon type={t.type} className="size-4 shrink-0 text-zinc-500" />
                <Link to={`/synthetics/tests/${t.id}`} className={clsx('min-w-0 flex-1 truncate text-[13px] hover:text-accent-200', t.rule === 'skipped' ? 'text-zinc-500 line-through' : 'text-zinc-100')}>
                  {t.name}
                </Link>
                <div className="hidden items-center gap-1 @xl:flex">
                  {t.tags.slice(0, 4).map((tag) => (
                    <Badge key={tag} tone="slate">
                      {tag}
                    </Badge>
                  ))}
                </div>
                <StatusPill status={t.status as MonitorStatus} />
                <RuleBadge rule={t.rule} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-6 text-center text-xs text-zinc-500">No test matches this suite yet. Edit the tag query or pick tests.</p>
        )}
      </SectionCard>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <SectionCard title="Recent batches" bodyClassName="p-0">
          {batches.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {batches.slice(0, 8).map((b) => {
                // The suite's own name says nothing here, so runs without a commit fall back to how they started.
                const title = batchTitle(b) === suite.name ? (b.source === 'manual' ? 'Run now' : b.source === 'ci' ? 'CI run' : 'API run') : batchTitle(b);
                return (
                  <li key={b.id}>
                    <Link to={`/synthetics/ci/${b.id}`} className="block px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                      <div className="flex items-center gap-2">
                        <BatchStatusBadge status={b.status} />
                        <span className="min-w-0 truncate text-[13px] text-zinc-200" title={title}>
                          {title}
                        </span>
                        <span className="ml-auto shrink-0 text-xs text-zinc-500">
                          <RelativeTime value={b.createdAt} />
                        </span>
                      </div>
                      <CiMetaLine metadata={b.metadata} className="mt-1" />
                      <div className="mt-1.5 flex items-center gap-3">
                        <CountsBar counts={b.counts} className="flex-1" />
                        <span className="tabular shrink-0 text-[11px] text-zinc-400">
                          {b.counts.passed}/{b.counts.total} passed
                        </span>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-4 py-6 text-center text-xs text-zinc-500">Not run yet.</p>
          )}
        </SectionCard>
        <div className="space-y-5">
          <OverridesCard overrides={suite.overrides} description="Applied to every test when the suite runs." />
          <SectionCard title="Run from CI" icon={<Terminal />}>
            <CodeBlock code={`npx tsx scripts/synthetics-ci.ts run \\\n  --suite ${JSON.stringify(suite.name)} \\\n  --junit synthetics.xml`} />
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function SuiteEditor({ suite, onClose, onSaved }: { suite: SyntheticSuite | null; onClose: () => void; onSaved: (s: SyntheticSuite) => void }) {
  const overview = useSyntheticsOverview();
  const all: SyntheticTestSummary[] = overview.data?.tests ?? [];
  const [name, setName] = useState(suite?.name ?? '');
  const [description, setDescription] = useState(suite?.description ?? '');
  const [tagQuery, setTagQuery] = useState(suite?.selector.tagQuery ?? '');
  const [testIds, setTestIds] = useState<string[]>(suite?.selector.testIds ?? []);
  const [rules, setRules] = useState<Record<string, ExecutionRule>>(suite?.rules ?? {});
  const [overrides, setOverrides] = useState<TestOverrides>(suite?.overrides ?? {});
  const [error, setError] = useState<string | null>(null);

  const matched = useMemo(() => {
    const ids = new Set(testIds);
    const q = tagQuery.trim();
    return all.filter((t) => ids.has(t.id) || (q ? matchesTagQuery(q, { name: t.name, type: t.type, tags: t.tags }) : false));
  }, [all, testIds, tagQuery]);
  const byTag = useMemo(() => new Set(tagQuery.trim() ? all.filter((t) => matchesTagQuery(tagQuery.trim(), { name: t.name, type: t.type, tags: t.tags })).map((t) => t.id) : []), [all, tagQuery]);
  const knownTags = useMemo(() => [...new Set(all.flatMap((t) => t.tags))].sort(), [all]);

  const save = useAction(
    () => {
      const body = {
        name: name.trim(),
        description: description.trim(),
        selector: { ...(tagQuery.trim() ? { tagQuery: tagQuery.trim() } : {}), ...(testIds.length ? { testIds } : {}) },
        overrides: cleanOverrides(overrides),
        rules: Object.fromEntries(Object.entries(rules).filter(([id, r]) => r !== 'blocking' && matched.some((t) => t.id === id))),
      };
      return suite ? syntheticsApi.updateSuite(suite.id, body) : syntheticsApi.createSuite(body);
    },
    {
      invalidate: [['synthetics']],
      success: suite ? 'Suite saved' : 'Suite created',
      silent: true,
      onSuccess: onSaved,
      onError: (err) => setError(errorMessage(err)),
    },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Layers />}
      title={suite ? `Edit ${suite.name}` : 'New suite'}
      footer={
        <>
          {error && <span className="mr-auto text-xs text-rose-300">{error}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!name.trim() || (!tagQuery.trim() && !testIds.length)} onClick={() => save.mutate()}>
            {suite ? 'Save suite' : 'Create suite'}
          </Button>
        </>
      }
    >
      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-[1fr_1.4fr]">
          <Field label="Name" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout" autoFocus />
          </Field>
          <Field label="Description">
            <Textarea rows={1} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Runs on every pull request to the storefront" />
          </Field>
        </div>

        <FormSection title="Tests" description="Tests matching the tag query plus the ones you pick. New tests with matching tags join automatically.">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Tag query"
              hint={
                <>
                  Space-separated: <code>env:prod</code>, <code>checkout*</code>, <code>type:browser</code>, <code>type:mobile</code>, <code>name:login</code>; <code>-wip</code> excludes.
                </>
              }
            >
              <Input mono value={tagQuery} onChange={(e) => setTagQuery(e.target.value)} placeholder="checkout env:prod -wip" leading={<Tags />} />
            </Field>
            <Field label="Also include">
              <MultiSelect
                value={testIds}
                onChange={setTestIds}
                placeholder="Pick tests"
                options={all.map((t) => ({ value: t.id, label: t.name, hint: isMobileTestType(t.type) ? 'Mobile' : t.type === 'api' ? 'API' : 'Browser', group: t.tags[0] }))}
              />
            </Field>
          </div>
          {knownTags.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <span className="mr-1 text-[11px] text-zinc-500">Tags:</span>
              {knownTags.slice(0, 24).map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setTagQuery((q) => (q.split(/\s+/).includes(tag) ? q : `${q.trim()} ${tag}`.trim()))}
                  className="cursor-pointer rounded-md bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[11px] text-zinc-400 hover:bg-zinc-700 hover:text-zinc-100"
                >
                  {tag}
                </button>
              ))}
            </div>
          )}
          <div className="mt-3 overflow-hidden rounded-lg border border-zinc-800">
            <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
              <span className="font-medium text-zinc-300">
                {matched.length} test{matched.length === 1 ? '' : 's'} selected
              </span>
              {overview.isLoading && <Spinner className="size-3.5" />}
              <span className="text-zinc-500">Execution rule</span>
            </div>
            {matched.length ? (
              <ul className="max-h-64 divide-y divide-zinc-800/60 overflow-y-auto">
                {matched.map((t) => (
                  <li key={t.id} className="flex items-center gap-3 px-3 py-1.5">
                    <TestTypeIcon type={t.type} className="size-3.5 shrink-0 text-zinc-500" />
                    <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{t.name}</span>
                    <span className="text-[11px] text-zinc-500">{byTag.has(t.id) ? 'tag match' : 'picked'}</span>
                    <Select inputSize="sm" className="w-36" value={rules[t.id] ?? 'blocking'} onChange={(e) => setRules((r) => ({ ...r, [t.id]: e.target.value as ExecutionRule }))} options={RULES} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-3 py-5 text-center text-xs text-zinc-500">{tagQuery.trim() || testIds.length ? 'Nothing matches yet.' : 'Enter a tag query or pick tests.'}</p>
            )}
          </div>
        </FormSection>

        <FormSection title="Overrides" description="Applied to every test when the suite runs. CI runs can override them again.">
          <OverridesEditor value={overrides} onChange={setOverrides} />
        </FormSection>
      </div>
    </Modal>
  );
}
