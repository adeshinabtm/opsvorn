// Scanner rule editor: what to find, where to look and what to do with matches, with a live try-it.
import {
  PIPELINE_LIMITS,
  PIPELINE_SIGNALS,
  SDS_ACTION_INFO,
  SDS_ACTIONS,
  SDS_CATEGORIES,
  SDS_DEFAULT_TARGETS,
  SDS_EVENT_TAG,
  SDS_LIBRARY,
  SDS_LIBRARY_BY_ID,
  type SdsLibraryEntry,
  type SdsRuleInfo,
  type SdsRuleInput,
  type SdsScanResult,
  type SdsTargets,
  sdsRuleSlug,
} from '@shared/pipelines';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowLeft, BarChart3, BookOpen, Braces, CheckCircle2, EyeOff, Filter, FlaskConical, MoreHorizontal, RotateCcw, ScanSearch, ScrollText, Trash2, TriangleAlert, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Checkbox, Field, Input, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle, useTagDraft } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton, Spinner } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { QueryInput, queryProblem } from '../pipelines/common';
import { SDS_KEYS, sdsApi, useSdsRule } from './api';
import { ACTION_ICON, HighlightedText, LibraryExample, ruleColors, ruleLogsHref, SdsHeader } from './common';

const BLANK: SdsRuleInput = {
  name: '',
  description: '',
  libraryId: null,
  pattern: '',
  keywords: [],
  proximity: 40,
  signals: ['logs', 'spans'],
  scope: '',
  targets: SDS_DEFAULT_TARGETS,
  action: 'redact',
  replacement: '[REDACTED]',
  maskKeep: 4,
  enabled: true,
};

const CUSTOM_SAMPLE = 'POST /v1/orders customer=CUS-00048213 employee=EMP-00731 email=ada@example.com card=4111 1111 1111 1111 status=201';

const fromLibrary = (e: SdsLibraryEntry): SdsRuleInput => ({ ...BLANK, name: e.name, libraryId: e.id, action: e.defaultAction, replacement: e.defaultReplacement });

/** The editable fields in a stable shape (dirty tracking compares JSON). */
function toDraft(r: SdsRuleInput): SdsRuleInput {
  return {
    name: r.name,
    description: r.description,
    libraryId: r.libraryId,
    pattern: r.pattern,
    keywords: [...r.keywords],
    proximity: r.proximity,
    signals: PIPELINE_SIGNALS.filter((s) => r.signals.includes(s)),
    scope: r.scope,
    targets: { message: r.targets.message, attributes: r.targets.attributes, paths: [...r.targets.paths], tags: r.targets.tags },
    action: r.action,
    replacement: r.replacement,
    maskKeep: r.maskKeep,
    enabled: r.enabled,
  };
}

const cleaned = (d: SdsRuleInput): SdsRuleInput => ({
  ...d,
  name: d.name.trim(),
  description: d.description.trim(),
  pattern: d.libraryId ? '' : d.pattern.trim(),
  scope: d.scope.trim(),
  targets: { ...d.targets, paths: d.targets.attributes === 'paths' ? d.targets.paths.map((p) => p.trim().replace(/^@/, '')).filter(Boolean) : [] },
});

/** Syntax problems the browser can spot; the server also refuses patterns that backtrack heavily. */
function patternProblem(pattern: string): string | null {
  const p = pattern.trim();
  if (!p) return 'Enter a regular expression';
  if (p.length > PIPELINE_LIMITS.maxPatternLength) return `At most ${PIPELINE_LIMITS.maxPatternLength} characters`;
  const inline = /^\(\?([imsu]+)\)/.exec(p);
  try {
    const re = new RegExp(inline ? p.slice(inline[0].length) : p, inline ? [...new Set(inline[1]!.split(''))].join('') : '');
    if (re.test('')) return 'The pattern matches the empty string';
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid regular expression';
  }
  return null;
}

interface Problems {
  name?: string;
  pattern?: string;
  signals?: string;
  targets?: string;
  paths?: string;
  scope?: string;
}

function problemsOf(d: SdsRuleInput): Problems {
  const p: Problems = {};
  if (!d.name.trim()) p.name = 'A name is required';
  if (!d.libraryId) {
    const pattern = patternProblem(d.pattern);
    if (pattern) p.pattern = pattern;
  }
  if (!d.signals.length) p.signals = 'Choose logs, spans or both';
  if (!d.targets.message && d.targets.attributes === 'none' && !d.targets.tags) p.targets = 'Scan at least one of the message, attributes or tags';
  if (d.targets.attributes === 'paths' && !d.targets.paths.length) p.paths = 'List the attribute paths to scan';
  const scope = queryProblem(d.scope);
  if (scope) p.scope = scope;
  return p;
}

export function RuleEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  if (id) return <ExistingRule id={id} />;
  const lib = SDS_LIBRARY_BY_ID[params.get('library') ?? ''];
  return <RuleEditor key={`new:${lib?.id ?? ''}`} initial={lib ? fromLibrary(lib) : BLANK} />;
}

function ExistingRule({ id }: { id: string }) {
  const query = useSdsRule(id);
  if (query.data) return <RuleEditor key={id} rule={query.data} initial={query.data} />;
  const missing = query.error instanceof ApiError && (query.error.status === 404 || query.error.status === 400);
  return (
    <>
      <SdsHeader tab="rules" />
      <Card>
        {query.isLoading ? (
          <LoadingState label="Loading rule…" />
        ) : missing ? (
          <EmptyState
            icon={<EyeOff />}
            title="Rule not found"
            description="It may have been deleted."
            action={
              <ButtonLink to="/sensitive-data" size="sm" icon={<ArrowLeft />}>
                All rules
              </ButtonLink>
            }
          />
        ) : (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        )}
      </Card>
    </>
  );
}

type TestResult = SdsScanResult & { text: string };

/** Runs the draft's pattern and action on the sample (debounced; admins only). */
function useRuleTest(draft: SdsRuleInput, text: string, enabled: boolean) {
  const payload: Partial<SdsRuleInput> = {
    name: draft.name.trim() || 'Draft rule',
    libraryId: draft.libraryId,
    pattern: draft.libraryId ? '' : draft.pattern.trim(),
    keywords: draft.keywords,
    proximity: draft.proximity,
    action: draft.action,
    replacement: draft.replacement,
    maskKeep: draft.maskKeep,
  };
  const key = useDebounced(enabled && text.trim() ? JSON.stringify([text, payload]) : '', 350);
  return useQuery({
    queryKey: ['sensitive-data', 'rule-test', key],
    queryFn: async (): Promise<TestResult> => {
      const [t, rule] = JSON.parse(key) as [string, Partial<SdsRuleInput>];
      return { ...(await sdsApi.testRule(t, rule)), text: t };
    },
    enabled: Boolean(key),
    retry: false,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

function RuleEditor({ rule, initial }: { rule?: SdsRuleInfo; initial: SdsRuleInput }) {
  const typing = useTagDraft();
  const admin = useCan('admin');
  const readOnly = !admin;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [saved, setSaved] = useState(rule);
  const [baseline, setBaseline] = useState(() => JSON.stringify(toDraft(initial)));
  const [draft, setDraft] = useState(() => toDraft(initial));
  const [showProblems, setShowProblems] = useState(false);
  const lib = draft.libraryId ? SDS_LIBRARY_BY_ID[draft.libraryId] : undefined;
  const lastLibrary = useRef(initial.libraryId ?? SDS_LIBRARY[0]!.id);
  const [sample, setSample] = useState(() => (initial.libraryId ? (SDS_LIBRARY_BY_ID[initial.libraryId]?.example ?? CUSTOM_SAMPLE) : CUSTOM_SAMPLE));
  const dirty = JSON.stringify(draft) !== baseline;
  const problems = problemsOf(draft);
  const problemCount = Object.keys(problems).length;
  useDocumentTitle(saved ? saved.name : 'New scanner rule');

  const testable = admin && !problems.pattern;
  const test = useRuleTest(draft, sample, testable);
  const serverPatternError = !draft.libraryId && test.error instanceof ApiError && test.error.status === 400 && testable ? test.error.message : null;

  const set = <K extends keyof SdsRuleInput>(k: K, v: SdsRuleInput[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const setTargets = (t: Partial<SdsTargets>) => setDraft((d) => ({ ...d, targets: { ...d.targets, ...t } }));

  const isExample = (s: string) => !s.trim() || s === CUSTOM_SAMPLE || SDS_LIBRARY.some((e) => e.example === s);
  const chooseLibrary = (id: string) => {
    const next = SDS_LIBRARY_BY_ID[id];
    if (!next) return;
    lastLibrary.current = id;
    setDraft((d) => {
      const prev = d.libraryId ? SDS_LIBRARY_BY_ID[d.libraryId] : undefined;
      const defaultName = !d.name.trim() || d.name === prev?.name;
      return { ...d, libraryId: id, name: defaultName ? next.name : d.name, action: next.defaultAction, replacement: next.defaultReplacement };
    });
    setSample((s) => (isExample(s) ? next.example : s));
  };
  const setMode = (mode: 'library' | 'custom') => {
    if (mode === 'library') return chooseLibrary(lastLibrary.current);
    setDraft((d) => {
      const prev = d.libraryId ? SDS_LIBRARY_BY_ID[d.libraryId] : undefined;
      return {
        ...d,
        libraryId: null,
        name: prev && d.name === prev.name ? '' : d.name,
        replacement: prev && d.replacement === prev.defaultReplacement ? '[REDACTED]' : d.replacement,
      };
    });
    setSample((s) => (isExample(s) ? CUSTOM_SAMPLE : s));
  };

  const save = useMutation({
    mutationFn: (input: SdsRuleInput) => (saved ? sdsApi.update(saved.id, input) : sdsApi.create(input)),
    onSuccess: (r) => {
      qc.setQueryData(SDS_KEYS.rule(r.id), r);
      void qc.invalidateQueries({ queryKey: SDS_KEYS.rules, exact: true });
      if (!saved) {
        toast.success(`Created “${r.name}”`, { description: 'New events are scanned with it from now on.' });
        navigate(`/sensitive-data/rules/${r.id}`, { replace: true });
        return;
      }
      const next = toDraft(r);
      setSaved(r);
      setDraft(next);
      setBaseline(JSON.stringify(next));
      setShowProblems(false);
      toast.success('Rule saved');
    },
    onError: (err) => toast.error(saved ? 'Could not save the rule' : 'Could not create the rule', { description: errorMessage(err) }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => sdsApi.remove(id),
    onSuccess: (_d, id) => {
      qc.setQueryData<SdsRuleInfo[]>(SDS_KEYS.rules, (old) => old?.filter((x) => x.id !== id));
      qc.removeQueries({ queryKey: SDS_KEYS.rule(id) });
      void qc.invalidateQueries({ queryKey: SDS_KEYS.rules, exact: true });
      toast.success(`Deleted “${saved?.name ?? 'rule'}”`);
      navigate('/sensitive-data');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const submit = () => {
    if (readOnly || save.isPending || (saved && !dirty)) return;
    if (problemCount > 0) {
      setShowProblems(true);
      toast.error(Object.values(problems)[0] as string);
      return;
    }
    save.mutate(cleaned(draft));
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        submitRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!dirty || readOnly) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty, readOnly]);

  const discard = async () => {
    const ok = await confirmDialog({ title: 'Discard changes?', message: 'Your unsaved changes to this rule will be lost.', confirmLabel: 'Discard', danger: true });
    if (!ok) return;
    setDraft(JSON.parse(baseline) as SdsRuleInput);
    setShowProblems(false);
  };

  const askDelete = async () => {
    if (!saved) return;
    const ok = await confirmDialog({
      title: `Delete “${saved.name}”?`,
      message: 'New events are no longer scanned for this pattern. Events already stored keep their redactions, and past findings stay in the findings report.',
      confirmLabel: 'Delete rule',
      danger: true,
    });
    if (ok) remove.mutate(saved.id);
  };

  const shown = (k: 'name' | 'pattern'): string | undefined => {
    if (!showProblems && (k === 'name' || !draft.pattern.trim())) return undefined;
    return problems[k];
  };
  const keywordsActive = draft.keywords.length > 0 || Boolean(lib?.keywordsRequired && lib.keywords?.length);
  const slug = sdsRuleSlug(draft.name.trim() || 'rule');
  const menu: MenuItem[] = [
    ...(saved
      ? ([
          { label: 'Matched logs', icon: <ScrollText />, href: ruleLogsHref(saved.name) },
          { label: 'Findings report', icon: <BarChart3 />, href: '/sensitive-data?tab=findings' },
        ] satisfies MenuItem[])
      : []),
    { label: 'Test saved rules', icon: <ScanSearch />, href: '/sensitive-data?tab=scanner' },
    ...(saved && admin ? (['divider', { label: 'Delete rule', icon: <Trash2 />, danger: true, onClick: () => void askDelete() }] satisfies MenuItem[]) : []),
  ];

  return (
    <>
      <SdsHeader tab="rules" />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Link to="/sensitive-data" className="flex shrink-0 items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
            <ArrowLeft className="size-3.5" /> Rules
          </Link>
          <span className="text-zinc-700">/</span>
          <h2 className="truncate text-[15px] font-semibold text-zinc-100">{saved ? saved.name : 'New rule'}</h2>
          {saved && !saved.enabled && <span className="rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Off</span>}
          {dirty && !readOnly && saved && (
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-amber-300/90">
              <span className="size-1.5 rounded-full bg-amber-400" /> Unsaved changes
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {readOnly ? (
            <span className="text-xs text-zinc-500">Read only — admins can edit scanner rules.</span>
          ) : (
            <>
              {problemCount > 0 && showProblems && (
                <span className="flex items-center gap-1 text-xs text-rose-300">
                  <TriangleAlert className="size-3.5" />
                  {problemCount} problem{problemCount === 1 ? '' : 's'} to fix
                </span>
              )}
              {dirty && saved && (
                <Button size="sm" variant="ghost" icon={<Undo2 />} onClick={() => void discard()}>
                  Discard
                </Button>
              )}
              <Button size="sm" variant="primary" onClick={submit} loading={save.isPending} disabled={Boolean(saved) && !dirty && !typing} title={`${saved ? 'Save' : 'Create'} (⌘S)`}>
                {saved ? 'Save changes' : 'Create rule'}
              </Button>
            </>
          )}
          <Menu
            width="w-48"
            items={menu}
            trigger={({ toggle }) => (
              <IconButton label="More" size="md" variant="secondary" onClick={toggle}>
                <MoreHorizontal />
              </IconButton>
            )}
          />
        </div>
      </div>

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,27rem)]">
        <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-4">
          <SectionCard title="What to find" icon={<ScanSearch />} description="A pattern from the library, or your own regular expression" bodyClassName="flex flex-col gap-4 p-4">
            <SegmentedControl
              value={draft.libraryId ? 'library' : 'custom'}
              onChange={setMode}
              className="self-start"
              options={[
                { value: 'library', label: 'Library pattern', icon: <BookOpen /> },
                { value: 'custom', label: 'Custom regex', icon: <Braces /> },
              ]}
            />
            {lib ? (
              <div className="flex flex-col gap-3">
                <Field label="Pattern" htmlFor="sds-library">
                  <Select id="sds-library" value={lib.id} onChange={(e) => chooseLibrary(e.target.value)}>
                    {SDS_CATEGORIES.map((c) => (
                      <optgroup key={c} label={c}>
                        {SDS_LIBRARY.filter((e) => e.category === c).map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </Select>
                </Field>
                <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
                  <p className="text-[13px] text-zinc-300">{lib.description}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <Badge>{lib.category}</Badge>
                    {lib.validation && (
                      <Badge tone="emerald" icon={<CheckCircle2 />} title="Matches must also pass this check">
                        {lib.validation}
                      </Badge>
                    )}
                    {lib.keywordsRequired && (
                      <Badge tone="amber" title={`Counts only near: ${(lib.keywords ?? []).join(', ')}`}>
                        Needs a keyword nearby
                      </Badge>
                    )}
                  </div>
                  <LibraryExample entry={lib} className="mt-3" />
                </div>
              </div>
            ) : (
              <Field
                label="Regular expression"
                htmlFor="sds-pattern"
                required
                error={shown('pattern') ?? serverPatternError ?? undefined}
                hint={
                  <>
                    JavaScript syntax. Start with <code className="font-mono text-zinc-300">(?i)</code> to ignore case. Patterns that can backtrack heavily are refused.
                  </>
                }
              >
                <Input
                  id="sds-pattern"
                  mono
                  value={draft.pattern}
                  onChange={(e) => set('pattern', e.target.value)}
                  placeholder="\bEMP-\d{5}\b"
                  maxLength={PIPELINE_LIMITS.maxPatternLength}
                  spellCheck={false}
                  aria-invalid={Boolean(shown('pattern') || serverPatternError)}
                />
              </Field>
            )}
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
              <Field
                label="Keywords nearby"
                hint={
                  lib?.keywordsRequired && lib.keywords?.length
                    ? `Leave empty to use the library's: ${lib.keywords.join(', ')}.`
                    : 'Optional. Only count matches with one of these words shortly before them (case-insensitive).'
                }
              >
                <TagInput value={draft.keywords} onChange={(v) => set('keywords', v)} max={PIPELINE_LIMITS.maxKeywords} placeholder={lib?.keywords?.length ? lib.keywords.slice(0, 3).join(', ') : 'otp, code, pin'} />
              </Field>
              <Field label="Within" hint="Characters before the match">
                <NumberInput value={draft.proximity} onChange={(v) => set('proximity', v ?? 40)} min={1} max={200} suffix="chars" disabled={!keywordsActive} />
              </Field>
            </div>
          </SectionCard>

          <SectionCard title="Where to look" icon={<Filter />} description="Which events and which parts of them to scan" bodyClassName="flex flex-col gap-4 p-4">
            <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
              <Field label="Signals" error={problems.signals}>
                <div className="flex h-8 items-center gap-4">
                  {PIPELINE_SIGNALS.map((s) => (
                    <Checkbox
                      key={s}
                      label={s === 'logs' ? 'Logs' : 'Spans'}
                      checked={draft.signals.includes(s)}
                      onChange={(on) => set('signals', PIPELINE_SIGNALS.filter((x) => (x === s ? on : draft.signals.includes(x))))}
                    />
                  ))}
                </div>
              </Field>
              <Field label="Only events matching" htmlFor="sds-scope" hint="Leave empty to scan every event.">
                <QueryInput id="sds-scope" inputSize="md" value={draft.scope} onChange={(v) => set('scope', v)} placeholder="service:checkout env:prod" disabled={readOnly} />
              </Field>
            </div>
            <Field label="Fields" error={problems.targets}>
              <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
                <Checkbox
                  checked={draft.targets.message}
                  onChange={(message) => setTargets({ message })}
                  label={
                    <span>
                      Message <span className="text-zinc-500">· log message; span resource and status message</span>
                    </span>
                  }
                />
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="w-20 text-[13px] text-zinc-300">Attributes</span>
                    <SegmentedControl
                      size="sm"
                      value={draft.targets.attributes}
                      onChange={(attributes) => setTargets({ attributes })}
                      options={[
                        { value: 'all', label: 'All' },
                        { value: 'paths', label: 'Only these' },
                        { value: 'none', label: 'None' },
                      ]}
                    />
                  </div>
                  {draft.targets.attributes === 'paths' && (
                    <Field error={problems.paths} hint="Dotted paths; a path covers everything under it (http.request covers http.request.body).">
                      <TagInput value={draft.targets.paths} onChange={(paths) => setTargets({ paths })} max={50} placeholder="http.request.body, user.email" />
                    </Field>
                  )}
                </div>
                <Checkbox
                  checked={draft.targets.tags}
                  onChange={(tags) => setTargets({ tags })}
                  label={
                    <span>
                      Tag values <span className="text-zinc-500">· such as user:ada@example.com (logs)</span>
                    </span>
                  }
                />
              </div>
            </Field>
          </SectionCard>

          <SectionCard title="What to do with matches" icon={<EyeOff />} description="Applied before events are stored, archived or forwarded" bodyClassName="flex flex-col gap-4 p-4">
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Action">
              {SDS_ACTIONS.map((a) => {
                const Icon = ACTION_ICON[a];
                const active = draft.action === a;
                return (
                  <button
                    key={a}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => set('action', a)}
                    className={clsx(
                      'focus-ring flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-default',
                      active ? 'border-accent-500/60 bg-accent-500/[0.08]' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700',
                    )}
                  >
                    <span className={clsx('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border', active ? 'border-accent-400 bg-accent-500' : 'border-zinc-600')}>
                      {active && <span className="size-1.5 rounded-full bg-white" />}
                    </span>
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-100">
                        <Icon className="size-3.5 text-zinc-400" />
                        {SDS_ACTION_INFO[a].label}
                      </span>
                      <span className="mt-0.5 block text-xs text-zinc-500">{SDS_ACTION_INFO[a].description}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {draft.action === 'redact' && (
              <Field label="Replace with" htmlFor="sds-replacement" hint="The whole match is replaced by this text." className="max-w-sm">
                <Input id="sds-replacement" mono value={draft.replacement} onChange={(e) => set('replacement', e.target.value)} maxLength={200} placeholder="[REDACTED]" />
              </Field>
            )}
            {draft.action === 'mask' && (
              <Field label="Keep the last" hint="Letters and digits; separators stay. At least one character is always masked." className="max-w-sm">
                <NumberInput value={draft.maskKeep} onChange={(v) => set('maskKeep', v ?? 0)} min={0} max={32} suffix="chars" />
              </Field>
            )}
            {draft.action === 'hash' && (
              <p className="text-xs text-zinc-500">
                Hashes use a key unique to your organization: the same value always gets the same hash here, so you can still count and correlate it, but the hash can’t be looked up
                elsewhere.
              </p>
            )}
            {draft.action === 'tag' && (
              <p className="text-xs text-zinc-500">Values are kept as they are. Use this to learn where sensitive data shows up before you start redacting it.</p>
            )}
          </SectionCard>

          <SectionCard title="Details" bodyClassName="flex flex-col gap-4 p-4">
            <Field
              label="Name"
              htmlFor="sds-name"
              required
              error={shown('name')}
              hint={
                <>
                  Matched events are tagged{' '}
                  <code className="font-mono text-zinc-300">
                    {SDS_EVENT_TAG}:{slug}
                  </code>
                  .
                </>
              }
            >
              <Input id="sds-name" value={draft.name} onChange={(e) => set('name', e.target.value)} maxLength={100} placeholder="Employee IDs" />
            </Field>
            <Field label="Description" htmlFor="sds-description">
              <Textarea id="sds-description" value={draft.description} onChange={(e) => set('description', e.target.value)} maxLength={1000} rows={2} placeholder="Why this data is sensitive, who to ask" />
            </Field>
            <Toggle checked={draft.enabled} onChange={(v) => set('enabled', v)} label="Enabled" description="Turned-off rules keep their settings but scan nothing." />
          </SectionCard>
        </fieldset>

        <div className="min-w-0 xl:sticky xl:top-[4.5rem]">
          <TryIt sample={sample} onSample={setSample} lib={lib} admin={admin} blocked={Boolean(problems.pattern)} test={test} />
        </div>
      </div>
    </>
  );
}

function TryIt({
  sample,
  onSample,
  lib,
  admin,
  blocked,
  test,
}: {
  sample: string;
  onSample: (v: string) => void;
  lib: SdsLibraryEntry | undefined;
  admin: boolean;
  blocked: boolean;
  test: ReturnType<typeof useRuleTest>;
}) {
  const data = test.data;
  const colors = data ? ruleColors(data.matches) : undefined;
  const reset = lib ? lib.example : CUSTOM_SAMPLE;
  return (
    <SectionCard
      title="Try it"
      icon={<FlaskConical />}
      description="Runs this draft on a sample. Nothing is saved."
      bodyClassName="flex flex-col gap-3 p-4"
      actions={
        sample !== reset ? (
          <Button size="xs" variant="ghost" icon={<RotateCcw />} onClick={() => onSample(reset)}>
            Example
          </Button>
        ) : undefined
      }
    >
      <Textarea
        mono
        rows={5}
        value={sample}
        onChange={(e) => onSample(e.target.value)}
        maxLength={PIPELINE_LIMITS.maxScanLength}
        placeholder="Paste a log line, a request body or a stack trace"
        aria-label="Sample text"
        spellCheck={false}
      />
      {!admin ? (
        <p className="text-xs text-zinc-500">
          Only admins can try draft rules. The{' '}
          <Link to="/sensitive-data?tab=scanner" className="text-accent-300 hover:text-accent-200">
            scanner
          </Link>{' '}
          runs the saved rules on any text.
        </p>
      ) : blocked ? (
        <p className="text-xs text-zinc-500">Fix the pattern to try it.</p>
      ) : !sample.trim() ? (
        <p className="text-xs text-zinc-500">Paste a sample to see what the rule finds.</p>
      ) : test.error ? (
        <p className="rounded-md border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs text-rose-200">{errorMessage(test.error)}</p>
      ) : !data ? (
        <div className="flex h-24 items-center justify-center">
          <Spinner />
        </div>
      ) : (
        <div className={clsx('flex flex-col gap-3 transition-opacity', test.isFetching && 'opacity-60')}>
          <div className="flex items-center justify-between text-xs">
            {data.matches.length === 0 ? (
              <span className="text-zinc-400">No matches in this sample</span>
            ) : (
              <span className="font-medium text-violet-200">
                {data.matches.length} {data.matches.length === 1 ? 'match' : 'matches'}
              </span>
            )}
            <span className="flex items-center gap-1.5 text-zinc-600 tabular-nums">
              {test.isFetching && <Spinner className="size-3" />}
              {data.tookMs < 1 ? '<1' : data.tookMs.toFixed(1)} ms
            </span>
          </div>
          <div>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Found</div>
            <HighlightedText text={data.text} matches={data.matches} side="input" colors={colors} className="rounded-md border border-zinc-800 bg-zinc-950/70 px-2.5 py-2" />
          </div>
          <div>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Stored as</div>
            <HighlightedText text={data.output} matches={data.matches} side="output" colors={colors} className="rounded-md border border-zinc-800 bg-zinc-950/70 px-2.5 py-2" />
          </div>
        </div>
      )}
    </SectionCard>
  );
}
