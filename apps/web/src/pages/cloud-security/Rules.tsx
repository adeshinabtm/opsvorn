import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Copy, Pencil, Play, Plus, ScrollText, Trash2, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  FRAMEWORK_IDS,
  FRAMEWORKS,
  POSTURE_PROVIDERS,
  POSTURE_SEVERITIES,
  PROVIDER_LABELS,
  RESOURCE_TYPES,
  SEVERITY_RANK,
  resourceTypeLabel,
  type CustomRuleInput,
  type FrameworkId,
  type PostureCondition,
  type PostureFacetValue,
  type PostureProvider,
  type PostureRuleDetail,
  type PostureRuleSummary,
  type PostureSeverity,
  type RulePreviewResponse,
} from '@shared/posture';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, Select, Textarea, Toggle } from '../../components/form';
import { Badge, Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { postureApi, useFindings, useMeta, useResource, useResources, useRule, useRules, type RuleChange } from './api';
import {
  BASE,
  categoryLabel,
  CspmHeader,
  EvidenceTable,
  FacetPanel,
  FindingsTable,
  frameworkShort,
  ProviderBadge,
  providerDot,
  RemediationPanel,
  SEVERITY_META,
  SeverityBadge,
  severityDot,
  useUrlFilters,
  useUrlSearch,
  type FacetDef,
} from './parts';

// ---------------------------------------------------------------------------------------- list

type RuleStatus = 'failing' | 'passing' | 'no-data' | 'disabled';
type RuleSort = 'failing' | 'severity' | 'title';

const STATUS_ORDER: RuleStatus[] = ['failing', 'passing', 'no-data', 'disabled'];
const STATUS_LABELS: Record<RuleStatus, string> = { failing: 'Failing', passing: 'Passing', 'no-data': 'No resources', disabled: 'Disabled' };
const STATUS_DOTS: Record<RuleStatus, string> = { failing: 'bg-rose-400', passing: 'bg-emerald-400', 'no-data': 'bg-zinc-600', disabled: 'bg-zinc-700' };

const ruleStatus = (r: PostureRuleSummary): RuleStatus =>
  !r.enabled ? 'disabled' : r.counts.fail > 0 ? 'failing' : r.counts.pass > 0 || r.counts.muted > 0 ? 'passing' : 'no-data';

const RULE_FACETS: FacetDef[] = [
  { key: 'status', label: 'Status', icon: (v) => <span className={clsx('size-1.5 shrink-0 rounded-full', STATUS_DOTS[v as RuleStatus] ?? 'bg-zinc-600')} />, labelOf: (v) => STATUS_LABELS[v as RuleStatus] ?? v },
  { key: 'severity', label: 'Severity', icon: severityDot, labelOf: (v) => SEVERITY_META[v as PostureSeverity]?.label ?? v },
  { key: 'provider', label: 'Cloud', icon: providerDot, labelOf: (v) => PROVIDER_LABELS[v as PostureProvider] ?? v },
  { key: 'category', label: 'Category', labelOf: categoryLabel },
  { key: 'framework', label: 'Framework', labelOf: frameworkShort },
  { key: 'type', label: 'Resource type', labelOf: resourceTypeLabel },
  { key: 'origin', label: 'Origin', labelOf: (v) => (v === 'custom' ? 'Custom' : 'Built-in') },
];

const FIXED_ORDER: Record<string, readonly string[]> = { status: STATUS_ORDER, severity: POSTURE_SEVERITIES, provider: POSTURE_PROVIDERS, origin: ['built-in', 'custom'], framework: FRAMEWORK_IDS };

function facetValues(r: PostureRuleSummary, key: string): string[] {
  switch (key) {
    case 'status':
      return [ruleStatus(r)];
    case 'severity':
      return [r.severity];
    case 'provider':
      return [r.provider];
    case 'category':
      return [r.category];
    case 'framework':
      return Object.keys(r.frameworks);
    case 'type':
      return [r.resourceType];
    case 'origin':
      return [r.custom ? 'custom' : 'built-in'];
    default:
      return [];
  }
}

const SORTS = [
  { value: 'failing', label: 'Most failing' },
  { value: 'severity', label: 'Severity' },
  { value: 'title', label: 'Title' },
];

export default function Rules() {
  useDocumentTitle('Rules · Cloud security');
  const rules = useRules();
  const canEdit = useCan('responder');
  return (
    <>
      <CspmHeader
        section="rules"
        actions={
          canEdit && (
            <ButtonLink to={`${BASE}/rules/new`} variant="primary" icon={<Plus />}>
              New custom rule
            </ButtonLink>
          )
        }
      />
      {rules.isLoading ? (
        <LoadingState />
      ) : rules.error ? (
        <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
      ) : (
        <RuleList rules={rules.data ?? []} canEdit={canEdit} />
      )}
    </>
  );
}

function RuleList({ rules, canEdit }: { rules: PostureRuleSummary[]; canEdit: boolean }) {
  const navigate = useNavigate();
  const f = useUrlFilters();
  const [search, setSearch] = useUrlSearch();
  const sort = (f.params.get('sort') as RuleSort | null) ?? 'failing';
  const selected = useMemo(() => Object.fromEntries(RULE_FACETS.map((d) => [d.key, f.list(d.key)])), [f]);
  const needle = (f.params.get('q') ?? '').toLowerCase();
  const { facets, shown } = useMemo(() => {
    const matches = (r: PostureRuleSummary, except?: string) =>
      (!needle || r.title.toLowerCase().includes(needle) || r.id.includes(needle) || r.description.toLowerCase().includes(needle)) &&
      RULE_FACETS.every((d) => d.key === except || !selected[d.key]!.length || facetValues(r, d.key).some((v) => selected[d.key]!.includes(v)));
    const out: Record<string, PostureFacetValue[]> = {};
    for (const d of RULE_FACETS) {
      const counts = new Map<string, number>();
      for (const r of rules) if (matches(r, d.key)) for (const v of facetValues(r, d.key)) counts.set(v, (counts.get(v) ?? 0) + 1);
      const order = FIXED_ORDER[d.key];
      out[d.key] = [...counts]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => (order ? order.indexOf(a.value) - order.indexOf(b.value) : b.count - a.count || a.value.localeCompare(b.value)));
    }
    const list = rules.filter((r) => matches(r));
    list.sort((a, b) =>
      sort === 'title'
        ? a.title.localeCompare(b.title)
        : sort === 'severity'
          ? SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.counts.fail - a.counts.fail || a.title.localeCompare(b.title)
          : Number(b.enabled) - Number(a.enabled) || b.counts.fail - a.counts.fail || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.title.localeCompare(b.title),
    );
    return { facets: out, shown: list };
  }, [rules, selected, needle, sort]);
  const patch = useAction((v: { id: string; enabled: boolean }) => postureApi.patchRule(v.id, { enabled: v.enabled }), {
    invalidate: ['posture'],
    success: (r: RuleChange, v) => (v.enabled ? `Enabled "${r.rule.title}"` : `Disabled "${r.rule.title}"; its open findings are resolved`),
  });
  const custom = rules.filter((r) => r.custom).length;
  return (
    <div className="grid gap-4 lg:grid-cols-[232px_minmax(0,1fr)]">
      <FacetPanel defs={RULE_FACETS} facets={facets} className="hidden lg:block" />
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search rule titles, IDs and descriptions…" className="w-full sm:w-80" />
          <span className="text-xs text-zinc-500">
            {pluralize(rules.length - custom, 'built-in rule')}
            {custom > 0 && `, ${custom} custom`}
          </span>
          <Select value={sort} onChange={(e) => f.set('sort', e.target.value === 'failing' ? null : e.target.value)} options={SORTS} className="ml-auto w-40" aria-label="Sort" />
        </div>
        <Card className="overflow-hidden">
          {shown.length ? (
            <Table className="[&>table]:table-fixed [&>table]:min-w-[45rem]">
              <THead>
                <TH className="w-16">On</TH>
                <TH>Rule</TH>
                <TH className="w-28">Severity</TH>
                <TH className="w-[28%]">Frameworks</TH>
                <TH className="w-36 text-right">Failing · passing</TH>
              </THead>
              <tbody>
                {shown.map((r) => (
                  <TR key={r.id} onClick={() => navigate(`${BASE}/rules/${encodeURIComponent(r.id)}`)}>
                    <TD>
                      <div onClick={(e) => e.stopPropagation()} className="flex">
                        <Toggle size="sm" checked={r.enabled} disabled={!canEdit || patch.isPending} onChange={(enabled) => patch.mutate({ id: r.id, enabled })} />
                      </div>
                    </TD>
                    <TD>
                      <div className={clsx('truncate text-[13px] font-medium', r.enabled ? 'text-zinc-100' : 'text-zinc-500')} title={r.title}>
                        {r.title}
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                        <ProviderBadge provider={r.provider} className="shrink-0 !px-1 !py-0 text-[10px]" />
                        <span className="truncate">
                          {resourceTypeLabel(r.resourceType)} · {categoryLabel(r.category)} · <span className="font-mono">{r.id}</span>
                        </span>
                        {r.custom && <Badge tone="violet" className="shrink-0">Custom</Badge>}
                      </div>
                    </TD>
                    <TD>
                      <SeverityBadge severity={r.severity} />
                      {r.severity !== r.defaultSeverity && <div className="mt-0.5 text-[10px] text-zinc-500">was {r.defaultSeverity}</div>}
                    </TD>
                    <TD>
                      <div className="flex flex-wrap items-center gap-1" title={(Object.keys(r.frameworks) as FrameworkId[]).map(frameworkShort).join(', ') || undefined}>
                        {(Object.keys(r.frameworks) as FrameworkId[]).slice(0, 3).map((fw) => (
                          <Badge key={fw} tone="slate">
                            {frameworkShort(fw)}
                          </Badge>
                        ))}
                        {Object.keys(r.frameworks).length > 3 && <span className="text-[11px] text-zinc-500">+{Object.keys(r.frameworks).length - 3}</span>}
                      </div>
                    </TD>
                    <TD className="tabular text-right text-xs">
                      <span className={r.counts.fail ? 'font-medium text-rose-300' : 'text-zinc-500'}>{formatNumber(r.counts.fail)}</span>
                      <span className="text-zinc-600"> · </span>
                      <span className="text-zinc-400">{formatNumber(r.counts.pass)}</span>
                      {r.counts.muted > 0 && <div className="text-[10px] text-zinc-500">{r.counts.muted} muted</div>}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<ScrollText />} title="No matching rules" description="Clear a filter or search for something else." />
          )}
        </Card>
        {shown.length > 0 && <div className="px-1 text-xs text-zinc-500">{pluralize(shown.length, 'rule')}</div>}
      </div>
    </div>
  );
}

// -------------------------------------------------------------------------------------- detail

export function RuleView() {
  const { ruleId } = useParams();
  const rule = useRule(ruleId);
  useDocumentTitle(rule.data ? `${rule.data.title} · Rules` : 'Rule');
  return <QueryState query={rule}>{(r) => <RuleDetail rule={r} />}</QueryState>;
}

function RuleDetail({ rule }: { rule: PostureRuleDetail }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const failing = useFindings({ rule: rule.id, limit: '10', sort: 'risk' });
  const patch = useAction((body: { enabled?: boolean; severity?: PostureSeverity | null }) => postureApi.patchRule(rule.id, body), {
    invalidate: ['posture'],
    success: (r: RuleChange, body) =>
      body.enabled === false ? 'Rule disabled; its open findings are resolved' : body.enabled ? 'Rule enabled' : `Severity set to ${r.rule.severity}${r.evaluated ? '' : '; findings update in the background'}`,
  });
  const qc = useQueryClient();
  const remove = useAction(() => postureApi.deleteRule(rule.customId!), {
    success: 'Custom rule deleted',
    onSuccess: () => {
      // Skip the deleted rule's own query: this page is still mounted, so refetching it would 404.
      void qc.invalidateQueries({ queryKey: ['posture'], predicate: (q) => !(q.queryKey[1] === 'rule' && q.queryKey[2] === rule.id) });
      navigate(`${BASE}/rules`);
    },
  });
  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete "${rule.title}"?`,
      message: 'The rule stops running and its findings, including muted ones, are removed. This cannot be undone.',
      confirmLabel: 'Delete rule',
      danger: true,
    });
    if (ok) remove.mutate();
  };
  const frameworks = Object.entries(rule.frameworks) as Array<[FrameworkId, string[]]>;
  const ruleQuery = `rule=${encodeURIComponent(rule.id)}`;
  return (
    <>
      <PageHeader
        back={{ to: `${BASE}/rules`, label: 'Rules' }}
        icon={<ScrollText />}
        title={rule.title}
        meta={
          <span className="inline-flex flex-wrap items-center gap-2">
            <SeverityBadge severity={rule.severity} />
            <ProviderBadge provider={rule.provider} full />
            <span>{resourceTypeLabel(rule.resourceType)}</span>
            <span>·</span>
            <span>{categoryLabel(rule.category)}</span>
            <span>·</span>
            <span className="font-mono">{rule.id}</span>
            {rule.custom ? <Badge tone="violet">Custom</Badge> : <Badge tone="slate">Built-in</Badge>}
            {!rule.enabled && <Badge tone="neutral">Disabled</Badge>}
          </span>
        }
        actions={
          canEdit && (
            <>
              {rule.custom ? (
                <>
                  <ButtonLink to={`${BASE}/rules/${encodeURIComponent(rule.id)}/edit`} variant="secondary" icon={<Pencil />}>
                    Edit
                  </ButtonLink>
                  <Button variant="danger" icon={<Trash2 />} loading={remove.isPending} onClick={() => void onDelete()}>
                    Delete
                  </Button>
                </>
              ) : (
                rule.condition && (
                  <ButtonLink to={`${BASE}/rules/new?from=${encodeURIComponent(rule.id)}`} variant="secondary" icon={<Copy />}>
                    Duplicate as custom rule
                  </ButtonLink>
                )
              )}
              <Button variant={rule.enabled ? 'secondary' : 'primary'} loading={patch.isPending && patch.variables?.enabled !== undefined} onClick={() => patch.mutate({ enabled: !rule.enabled })}>
                {rule.enabled ? 'Disable' : 'Enable'}
              </Button>
            </>
          )
        }
      />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,8fr)_minmax(0,4fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Failing resources" value={formatNumber(rule.counts.fail)} tone={rule.counts.fail ? 'rose' : 'neutral'} to={`${BASE}/findings?${ruleQuery}`} />
            <Stat label="Passing resources" value={formatNumber(rule.counts.pass)} tone={rule.counts.pass ? 'emerald' : 'neutral'} />
            <Stat label="Muted" value={formatNumber(rule.counts.muted)} to={rule.counts.muted ? `${BASE}/findings?${ruleQuery}&state=muted` : undefined} />
          </div>
          <SectionCard title="What it checks">
            <div className="flex flex-col gap-3 text-[13px] leading-relaxed">
              <p className="text-zinc-200">{rule.description || 'No description.'}</p>
              {rule.rationale && rule.rationale.trim() !== rule.description.trim() && (
                <div>
                  <div className="mb-0.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Why it matters</div>
                  <p className="text-zinc-400">{rule.rationale}</p>
                </div>
              )}
            </div>
          </SectionCard>
          <SectionCard
            title="Failing resources"
            bodyClassName=""
            actions={
              rule.counts.fail > 10 && (
                <Link to={`${BASE}/findings?${ruleQuery}`} className="text-xs text-accent-300 hover:underline">
                  View all {formatNumber(rule.counts.fail)}
                </Link>
              )
            }
          >
            {failing.isLoading ? (
              <LoadingState />
            ) : (
              <FindingsTable
                findings={failing.data?.findings ?? []}
                hideRule
                empty={<EmptyState compact title={rule.enabled ? 'Nothing is failing' : 'The rule is disabled'} description={rule.enabled ? 'Every evaluated resource passes this rule.' : 'Enable it to evaluate resources again.'} />}
              />
            )}
          </SectionCard>
          <SectionCard title="Logic" description={rule.condition ? 'Resources in scope pass when the condition holds.' : undefined}>
            {rule.condition ? (
              <div className="flex flex-col gap-3">
                {rule.scope && <CodeBlock code={JSON.stringify(rule.scope, null, 2)} label="Scope: which resources the rule applies to" />}
                <CodeBlock code={JSON.stringify(rule.condition, null, 2)} label="Condition: what a passing resource looks like" />
              </div>
            ) : (
              <p className="text-[13px] text-zinc-400">This check is implemented in code because it correlates several settings (for example policies, trust relationships and network paths), so it has no declarative condition.</p>
            )}
          </SectionCard>
          <SectionCard title="Remediation">
            <RemediationPanel remediation={rule.remediation} />
          </SectionCard>
        </div>
        <div className="flex flex-col gap-4">
          <SectionCard title="Severity" description={rule.custom ? 'Custom rule severity.' : `Default ${rule.defaultSeverity}. Overrides apply to new and existing findings.`}>
            <Select
              value={rule.custom || rule.severity !== rule.defaultSeverity ? rule.severity : ''}
              disabled={!canEdit || patch.isPending}
              onChange={(e) => patch.mutate({ severity: (e.target.value || null) as PostureSeverity | null })}
              options={[
                ...(rule.custom ? [] : [{ value: '', label: `Default (${SEVERITY_META[rule.defaultSeverity].label})` }]),
                ...POSTURE_SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label })),
              ]}
              aria-label="Severity"
            />
            <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">Findings on internet-exposed, sensitive or production resources are raised above the rule severity.</p>
          </SectionCard>
          <SectionCard title="Compliance mappings">
            {frameworks.length ? (
              <ul className="flex flex-col gap-2">
                {frameworks.map(([fw, controls]) => (
                  <li key={fw} className="flex items-start justify-between gap-3 text-[13px]">
                    <Link to={`${BASE}/compliance/${fw}`} className="text-zinc-200 hover:underline">
                      {FRAMEWORKS.find((x) => x.id === fw)?.name ?? fw}
                    </Link>
                    <span className="text-right font-mono text-xs text-zinc-400">{controls.join(', ')}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-zinc-500">Not mapped to a framework.</p>
            )}
          </SectionCard>
          <SectionCard title="Details">
            <DescriptionList
              items={[
                ['Rule ID', <span key="id" className="font-mono text-xs">{rule.id}</span>],
                ['Cloud', PROVIDER_LABELS[rule.provider]],
                ['Resource type', <span key="t">{resourceTypeLabel(rule.resourceType)} <span className="font-mono text-[11px] text-zinc-500">{rule.resourceType}</span></span>],
                ['Category', categoryLabel(rule.category)],
                rule.createdAt && ['Created', <RelativeTime key="c" value={rule.createdAt} />],
                rule.updatedAt && ['Updated', <RelativeTime key="u" value={rule.updatedAt} />],
              ]}
            />
          </SectionCard>
        </div>
      </div>
    </>
  );
}

// -------------------------------------------------------------------------------------- editor

interface MappingRow {
  key: number;
  framework: FrameworkId;
  controls: string;
}

interface Draft {
  title: string;
  description: string;
  provider: PostureProvider;
  resourceType: string;
  severity: PostureSeverity;
  enabled: boolean;
  scope: string;
  condition: string;
  console: string;
  cli: string;
  terraform: string;
  mappings: MappingRow[];
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

const EXAMPLE_CONDITION: PostureCondition = {
  all: [
    { path: 'versioning.status', op: 'eq', value: 'Enabled' },
    { path: 'tags.owner', op: 'not_empty' },
  ],
};

const BLANK: Draft = {
  title: 'S3 buckets must be versioned and have an owner',
  description: 'Every bucket keeps object versions and carries an owner tag, so data can be recovered and someone is accountable for it.',
  provider: 'aws',
  resourceType: 'aws.s3.bucket',
  severity: 'medium',
  enabled: true,
  scope: '',
  condition: json(EXAMPLE_CONDITION),
  console: '',
  cli: '',
  terraform: '',
  mappings: [],
};

function draftFrom(rule: PostureRuleDetail, copy: boolean): Draft {
  let key = 0;
  return {
    title: copy ? `${rule.title} (custom)` : rule.title,
    description: rule.description,
    provider: rule.provider,
    resourceType: rule.resourceType,
    severity: rule.severity,
    enabled: copy ? true : rule.enabled,
    scope: rule.scope ? json(rule.scope) : '',
    condition: rule.condition ? json(rule.condition) : '',
    console: rule.remediation.console ?? '',
    cli: rule.remediation.cli ?? '',
    terraform: rule.remediation.terraform ?? '',
    mappings: (Object.entries(rule.frameworks) as Array<[FrameworkId, string[]]>).map(([framework, controls]) => ({ key: ++key, framework, controls: controls.join(', ') })),
  };
}

function parseJson(text: string, required: boolean): { value: PostureCondition | null; error: string | null } {
  if (!text.trim()) return { value: null, error: required ? 'Required' : null };
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { value: null, error: 'Must be a JSON object' };
    return { value: v as PostureCondition, error: null };
  } catch (err) {
    return { value: null, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

function toInput(d: Draft): { input: CustomRuleInput | null; scopeError: string | null; conditionError: string | null } {
  const scope = parseJson(d.scope, false);
  const condition = parseJson(d.condition, true);
  if (scope.error || condition.error || !condition.value) return { input: null, scopeError: scope.error, conditionError: condition.error };
  const remediation = Object.fromEntries(
    (['console', 'cli', 'terraform'] as const).filter((k) => d[k].trim()).map((k) => [k, d[k].trim()]),
  );
  const frameworks = Object.fromEntries(
    d.mappings
      .map((m) => [m.framework, m.controls.split(',').map((c) => c.trim()).filter(Boolean)] as const)
      .filter(([, controls]) => controls.length),
  );
  return {
    input: {
      title: d.title.trim(),
      description: d.description.trim() || undefined,
      provider: d.provider,
      resourceType: d.resourceType,
      severity: d.severity,
      enabled: d.enabled,
      scope: scope.value,
      condition: condition.value,
      remediation,
      frameworks,
    },
    scopeError: null,
    conditionError: null,
  };
}

/** `rules/new` (optionally `?from=<ruleId>` to start from a built-in rule) and `rules/:ruleId/edit`. */
export function RuleEditor() {
  const { ruleId } = useParams();
  const [params] = useSearchParams();
  const from = ruleId ?? params.get('from') ?? undefined;
  const source = useRule(from);
  useDocumentTitle(ruleId ? 'Edit custom rule' : 'New custom rule');
  if (!from) return <RuleForm initial={BLANK} />;
  if (source.isLoading) return <LoadingState />;
  if (source.error || !source.data) return <ErrorState error={source.error ?? new Error('Rule not found')} onRetry={() => void source.refetch()} />;
  const rule = source.data;
  if (ruleId && !rule.custom) {
    return (
      <EmptyState
        icon={<ScrollText />}
        title="Built-in rules cannot be edited"
        description="Disable it or change its severity on the rule page, or start a custom rule from it."
        action={
          <ButtonLink to={`${BASE}/rules/new?from=${encodeURIComponent(rule.id)}`} variant="primary" icon={<Copy />}>
            Duplicate as custom rule
          </ButtonLink>
        }
      />
    );
  }
  return <RuleForm key={rule.id} initial={draftFrom(rule, !ruleId)} editing={ruleId ? rule : undefined} />;
}

function RuleForm({ initial, editing }: { initial: Draft; editing?: PostureRuleDetail }) {
  const navigate = useNavigate();
  const meta = useMeta();
  const [d, setD] = useState<Draft>(initial);
  const [preview, setPreview] = useState<RulePreviewResponse | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setD((prev) => ({ ...prev, [key]: value }));
  const nextKey = useMemo(() => ({ n: initial.mappings.length + 1 }), [initial]);
  const { input, scopeError, conditionError } = toInput(d);
  const typeCounts = useMemo(() => new Map((meta.data?.resourceTypes ?? []).map((t) => [t.id, t.count])), [meta.data]);
  const typeOptions = Object.entries(RESOURCE_TYPES)
    .filter(([, info]) => info.provider === d.provider)
    .map(([id, info]) => ({ value: id, label: typeCounts.get(id) ? `${info.label} (${typeCounts.get(id)})` : info.label }));
  const valid = Boolean(input && d.title.trim().length >= 3);
  const runPreview = useAction(() => postureApi.previewRule(input!), { onSuccess: setPreview });
  const save = useAction(() => (editing ? postureApi.updateRule(editing.customId!, input!) : postureApi.createRule(input!)), {
    invalidate: ['posture'],
    success: (r: RuleChange) => `${editing ? 'Saved' : 'Created'} "${r.rule.title}"${r.evaluated ? '' : '; findings update in the background'}`,
    onSuccess: (r: RuleChange) => navigate(`${BASE}/rules/${encodeURIComponent(r.rule.id)}`),
  });
  const setProvider = (provider: PostureProvider) =>
    setD((prev) => ({
      ...prev,
      provider,
      resourceType: RESOURCE_TYPES[prev.resourceType]?.provider === provider ? prev.resourceType : (Object.entries(RESOURCE_TYPES).find(([, i]) => i.provider === provider)?.[0] ?? ''),
    }));
  return (
    <>
      <PageHeader
        back={editing ? { to: `${BASE}/rules/${encodeURIComponent(editing.id)}`, label: editing.title } : { to: `${BASE}/rules`, label: 'Rules' }}
        icon={<ScrollText />}
        title={editing ? 'Edit custom rule' : 'New custom rule'}
        description="Custom rules use the same JSON condition language as the built-in checks and run on every scan."
        actions={
          <>
            <Button variant="secondary" icon={<Play />} disabled={!input} loading={runPreview.isPending} onClick={() => runPreview.mutate()}>
              Preview
            </Button>
            <Button variant="primary" disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
              {editing ? 'Save rule' : 'Create rule'}
            </Button>
          </>
        }
      />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Rule">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Title" required className="sm:col-span-2" error={d.title.trim().length > 0 && d.title.trim().length < 3 ? 'At least 3 characters' : undefined}>
                <Input value={d.title} onChange={(e) => set('title', e.target.value)} maxLength={200} />
              </Field>
              <Field label="Description" className="sm:col-span-2">
                <Textarea value={d.description} onChange={(e) => set('description', e.target.value)} rows={2} maxLength={2000} />
              </Field>
              <Field label="Cloud">
                <Select value={d.provider} onChange={(e) => setProvider(e.target.value as PostureProvider)} options={POSTURE_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABELS[p] }))} />
              </Field>
              <Field label="Resource type" hint="Counts are resources in the current inventory.">
                <Select value={d.resourceType} onChange={(e) => set('resourceType', e.target.value)} options={typeOptions} />
              </Field>
              <Field label="Severity">
                <Select value={d.severity} onChange={(e) => set('severity', e.target.value as PostureSeverity)} options={POSTURE_SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))} />
              </Field>
              <Field label="Status">
                <Toggle checked={d.enabled} onChange={(v) => set('enabled', v)} label={d.enabled ? 'Enabled' : 'Disabled'} />
              </Field>
            </div>
          </SectionCard>
          <SectionCard title="Logic" description="A resource passes when the condition holds. Paths are dotted config fields; tags, name and region are available too.">
            <div className="flex flex-col gap-3">
              <Field label="Scope (optional)" hint="Only resources matching the scope are evaluated, e.g. production-tagged ones." error={scopeError ?? undefined}>
                <Textarea value={d.scope} onChange={(e) => set('scope', e.target.value)} rows={3} mono spellCheck={false} placeholder='{ "path": "tags.env", "op": "eq", "value": "prod" }' />
              </Field>
              <Field label="Condition" required error={conditionError ?? undefined}>
                <Textarea value={d.condition} onChange={(e) => set('condition', e.target.value)} rows={10} mono spellCheck={false} />
              </Field>
              <OperatorHelp operators={meta.data?.operators} />
            </div>
          </SectionCard>
          <SectionCard title="Remediation and compliance">
            <div className="flex flex-col gap-3">
              <Field label="Console steps">
                <Textarea value={d.console} onChange={(e) => set('console', e.target.value)} rows={2} maxLength={4000} placeholder="S3 → <bucket> → Properties → Bucket Versioning → Enable" />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="CLI">
                  <Textarea value={d.cli} onChange={(e) => set('cli', e.target.value)} rows={3} mono maxLength={4000} />
                </Field>
                <Field label="Terraform">
                  <Textarea value={d.terraform} onChange={(e) => set('terraform', e.target.value)} rows={3} mono maxLength={4000} />
                </Field>
              </div>
              <Field label="Framework controls" hint="Failing resources count against these controls.">
                <div className="flex flex-col gap-2">
                  {d.mappings.map((m) => (
                    <div key={m.key} className="flex gap-2">
                      <Select
                        value={m.framework}
                        onChange={(e) => set('mappings', d.mappings.map((x) => (x.key === m.key ? { ...x, framework: e.target.value as FrameworkId } : x)))}
                        options={FRAMEWORKS.map((fw) => ({ value: fw.id, label: fw.short }))}
                        className="w-44"
                      />
                      <Input
                        value={m.controls}
                        onChange={(e) => set('mappings', d.mappings.map((x) => (x.key === m.key ? { ...x, controls: e.target.value } : x)))}
                        placeholder="Control IDs, comma separated"
                        className="flex-1"
                      />
                      <Button variant="ghost" icon={<Trash2 />} aria-label="Remove mapping" onClick={() => set('mappings', d.mappings.filter((x) => x.key !== m.key))} />
                    </div>
                  ))}
                  <div>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Plus />}
                      onClick={() => set('mappings', [...d.mappings, { key: nextKey.n++, framework: FRAMEWORKS.find((fw) => !d.mappings.some((m) => m.framework === fw.id))?.id ?? 'soc2', controls: '' }])}
                    >
                      Add mapping
                    </Button>
                  </div>
                </div>
              </Field>
            </div>
          </SectionCard>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <PreviewPanel preview={preview} pending={runPreview.isPending} />
          <SampleConfig resourceType={d.resourceType} />
        </div>
      </div>
    </>
  );
}

const OPERATOR_NOTES: Array<[string, string]> = [
  ['all / any / none', '{ "all": [ …conditions ] }'],
  ['Compare a field', '{ "path": "encryption.enabled", "op": "eq", "value": true }'],
  ['Any array element', '{ "path": "ingress[*].cidr", "op": "ne", "value": "0.0.0.0/0" }'],
  ['Nested element checks', '{ "path": "containers", "every": { "path": "privileged", "op": "ne", "value": true } }'],
];

function OperatorHelp({ operators }: { operators?: readonly string[] }) {
  return (
    <details className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2 text-xs text-zinc-400">
      <summary className="cursor-pointer text-zinc-300 select-none">Condition syntax</summary>
      <div className="mt-2 flex flex-col gap-2">
        {OPERATOR_NOTES.map(([label, example]) => (
          <div key={label}>
            <div className="text-[11px] text-zinc-500">{label}</div>
            <code className="font-mono text-[11px] text-zinc-300">{example}</code>
          </div>
        ))}
        {operators && (
          <div>
            <div className="mb-1 text-[11px] text-zinc-500">Operators</div>
            <div className="flex flex-wrap gap-1">
              {operators.map((op) => (
                <code key={op} className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                  {op}
                </code>
              ))}
            </div>
          </div>
        )}
      </div>
    </details>
  );
}

function PreviewPanel({ preview, pending }: { preview: RulePreviewResponse | null; pending: boolean }) {
  return (
    <SectionCard title="Preview" description="Evaluates the unsaved rule against the current inventory; nothing is stored." bodyClassName="">
      {pending && !preview ? (
        <LoadingState label="Evaluating…" />
      ) : preview ? (
        <div className={clsx(pending && 'opacity-60')}>
          <div className="grid grid-cols-3 gap-px border-b border-zinc-800/70 bg-zinc-800/70">
            {[
              ['Evaluated', preview.evaluated, 'text-zinc-100'],
              ['Failing', preview.failing, preview.failing ? 'text-rose-300' : 'text-zinc-100'],
              ['Passing', preview.passing, 'text-emerald-300'],
            ].map(([label, value, tone]) => (
              <div key={label as string} className="bg-zinc-900 px-4 py-2.5">
                <div className="text-[11px] text-zinc-500">{label}</div>
                <div className={clsx('tabular text-lg font-semibold', tone as string)}>{formatNumber(value as number)}</div>
              </div>
            ))}
          </div>
          {preview.skipped > 0 && <p className="border-b border-zinc-800/70 px-4 py-2 text-[11px] text-zinc-500">{pluralize(preview.skipped, 'resource')} outside the scope were skipped.</p>}
          {preview.results.length ? (
            <ul className="max-h-[28rem] divide-y divide-zinc-800/60 overflow-y-auto">
              {preview.results.map((r) => (
                <li key={r.resource.id} className="px-4 py-2">
                  <div className="flex items-center gap-2">
                    {r.pass ? <Badge tone="emerald">Pass</Badge> : <Badge tone="rose">Fail</Badge>}
                    <Link to={`${BASE}/inventory/${r.resource.id}`} className="min-w-0 flex-1 truncate text-[13px] text-zinc-200 hover:underline">
                      {r.resource.name}
                    </Link>
                    <span className="truncate text-[11px] text-zinc-500">
                      {r.resource.accountName}
                      {r.resource.region && ` · ${r.resource.region}`}
                    </span>
                  </div>
                  {!r.pass && r.evidence.length > 0 && (
                    <div className="mt-1.5 overflow-hidden rounded-md border border-zinc-800/70">
                      <EvidenceTable evidence={r.evidence.slice(0, 3)} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact title="No resources of this type" description="Nothing in the inventory matches the resource type and scope." />
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2 px-4 py-6 text-xs text-zinc-500">
          <Play className="size-3.5" /> Run a preview to see which resources would pass or fail.
        </div>
      )}
    </SectionCard>
  );
}

/** The document a condition sees, from one inventory resource of the chosen type. */
function SampleConfig({ resourceType }: { resourceType: string }) {
  const list = useResources({ type: resourceType, limit: '1' });
  const first = list.data?.resources[0];
  const detail = useResource(first?.id);
  const doc = detail.data ? { name: detail.data.name, region: detail.data.region, tags: detail.data.tags, ...detail.data.config } : null;
  return (
    <SectionCard title="Sample configuration" description={first ? `Fields available to conditions, from ${first.name}.` : 'Fields available to conditions.'}>
      {list.isLoading || (first && detail.isLoading) ? (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      ) : doc ? (
        <CodeBlock code={json(doc)} className="max-h-[32rem] overflow-y-auto" />
      ) : (
        <div className="flex items-start gap-2 text-xs text-zinc-500">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          No {resourceTypeLabel(resourceType)} is in the inventory yet, so there is no sample to show. The rule still runs once one is collected.
        </div>
      )}
    </SectionCard>
  );
}
