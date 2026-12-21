import { ArrowDown, ArrowUp, MoreHorizontal, Pencil, Play, Plus, Split, Tags, Trash2 } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import {
  COST_SPLIT_MODE_LABELS,
  COST_SPLIT_MODES,
  providerLabel,
  type CostRule,
  type CostRuleAction,
  type CostRuleMatch,
  type CostSplitMode,
  type CostUnallocatedRow,
} from '@shared/cost';
import type { TelemetryQuery } from '@shared/query';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import { costApi, useCostRules, useCostTagKeys, useCostValues, useRulePreview, useUnallocated, type CostRuleInput } from './api';
import { CostNav, DimensionValuesSelect, formatShare, money, ServiceSelect, shortDay, TelemetryQueryEditor, useRecentRange, useServiceNames } from './parts';

export default function Allocation() {
  useDocumentTitle('Cost allocation');
  const responder = useCan('responder');
  const rules = useCostRules();
  const report = useUnallocated();
  const services = useServiceNames();
  const [editing, setEditing] = useState<{ rule?: CostRule; draft?: CostRuleInput } | null>(null);

  const run = useAction(() => costApi.runAllocation(), {
    invalidate: [['cost']],
    success: (r) => `Allocated with ${pluralize(r.rules, 'rule')}${r.splitRows ? ` and ${formatNumber(r.splitRows)} split shares` : ''} in ${r.ms} ms`,
  });
  const reorder = useAction((ids: string[]) => costApi.reorderRules(ids), { invalidate: [['cost']] });
  const toggle = useAction((r: CostRule) => costApi.updateRule(r.id, { name: r.name, enabled: !r.enabled, match: r.match, action: r.action }), {
    invalidate: [['cost']],
    success: (r) => (r.enabled ? `"${r.name}" enabled` : `"${r.name}" disabled`),
  });
  const remove = useAction((id: string) => costApi.deleteRule(id), { invalidate: [['cost']], success: 'Rule deleted' });

  const list = rules.data?.rules ?? [];
  const move = (i: number, dir: -1 | 1) => {
    const ids = list.map((r) => r.id);
    const j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    reorder.mutate(ids);
  };

  const r = report.data;
  const teamShare = r && r.total > 0 ? 1 - r.unallocatedTeam / r.total : null;
  const serviceShare = r && r.total > 0 ? 1 - r.unallocatedService / r.total : null;

  return (
    <>
      <PageHeader
        icon={<Split />}
        title="Allocation"
        description="Rules map bill rows to teams and Opsvorn services, top to bottom: the first rule that can set a row's team or service wins. Shared costs can be split evenly, by fixed percentages, by each target's direct cost, or by a telemetry query."
        actions={
          responder && (
            <>
              <Button icon={<Play />} onClick={() => run.mutate()} loading={run.isPending}>
                Run allocation
              </Button>
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
                New rule
              </Button>
            </>
          )
        }
      />
      <CostNav />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat
            label="Cost with a team"
            value={formatShare(teamShare, 1)}
            sub={r ? `${money(r.unallocatedTeam)} without one` : undefined}
            tone={teamShare === null ? 'neutral' : teamShare >= 0.9 ? 'emerald' : teamShare >= 0.7 ? 'amber' : 'rose'}
          />
          <Stat
            label="Cost with an Opsvorn service"
            value={formatShare(serviceShare, 1)}
            sub={r ? `${money(r.unallocatedService)} without one` : undefined}
            tone={serviceShare === null ? 'neutral' : serviceShare >= 0.9 ? 'emerald' : serviceShare >= 0.7 ? 'amber' : 'rose'}
          />
          <Stat label="Cost in scope" value={r ? money(r.total) : '—'} sub={r ? `${shortDay(r.from)} – ${shortDay(r.to)}` : undefined} />
          <Stat label="Rules" value={list.length} sub={`${list.filter((x) => x.enabled).length} enabled`} />
        </div>

        <SectionCard title="Rules" description="Evaluated in order on every import and after each change" bodyClassName="p-0">
          {rules.error ? (
            <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
          ) : rules.isLoading ? (
            <LoadingState />
          ) : !list.length ? (
            <EmptyState
              compact
              icon={<Split />}
              title="No allocation rules"
              description="Start with a rule that reads team and service tags, then assign whole accounts and split shared costs."
              action={
                responder && (
                  <Button variant="primary" icon={<Tags />} onClick={() => setEditing({ draft: tagRuleDraft('team', 'service') })}>
                    Use team and service tags
                  </Button>
                )
              }
            />
          ) : (
            <ol className="divide-y divide-zinc-800/60">
              {list.map((rule, i) => (
                <li key={rule.id} className="flex items-start gap-3 px-4 py-3">
                  <span className="tabular mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-xs text-zinc-400">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" className="cursor-pointer truncate text-left text-[13px] font-medium text-zinc-100 hover:text-zinc-50" onClick={() => setEditing({ rule })}>
                        {rule.name}
                      </button>
                      {!rule.enabled && <Badge tone="slate">Disabled</Badge>}
                      {rule.stats.warning && (
                        <Badge tone="amber" title={rule.stats.warning}>
                          Check split
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-zinc-400">
                      <MatchSummary match={rule.match} />
                      <span className="text-zinc-600">→</span>
                      <ActionSummary action={rule.action} services={services} />
                    </div>
                    {rule.stats.warning && <div className="mt-1 text-xs text-amber-300/80">{rule.stats.warning}</div>}
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="tabular text-[13px] font-medium text-zinc-100">{rule.stats.cost !== undefined ? money(rule.stats.cost) : '—'}</div>
                    <div className="text-xs text-zinc-500">{!rule.enabled ? 'Skipped' : rule.stats.rows !== undefined ? `${formatNumber(rule.stats.rows)} rows, 30 days` : 'Not run yet'}</div>
                  </div>
                  {responder && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <IconButton label="Move up" size="sm" disabled={i === 0 || reorder.isPending} onClick={() => move(i, -1)}>
                        <ArrowUp />
                      </IconButton>
                      <IconButton label="Move down" size="sm" disabled={i === list.length - 1 || reorder.isPending} onClick={() => move(i, 1)}>
                        <ArrowDown />
                      </IconButton>
                      <Toggle size="sm" checked={rule.enabled} onChange={() => toggle.mutate(rule)} disabled={toggle.isPending} />
                      <Menu
                        trigger={({ toggle: open }) => (
                          <IconButton label="Rule actions" size="sm" onClick={open}>
                            <MoreHorizontal />
                          </IconButton>
                        )}
                        items={[
                          { label: 'Edit', icon: <Pencil />, onClick: () => setEditing({ rule }) },
                          { label: 'Duplicate', icon: <Plus />, onClick: () => setEditing({ draft: { name: `${rule.name} (copy)`, enabled: rule.enabled, match: rule.match, action: rule.action } }) },
                          'divider',
                          {
                            label: 'Delete',
                            icon: <Trash2 />,
                            danger: true,
                            onClick: async () => {
                              if (await confirmDialog({ title: `Delete "${rule.name}"?`, message: 'Costs it allocated are re-allocated by the remaining rules.', confirmLabel: 'Delete rule', danger: true }))
                                remove.mutate(rule.id);
                            },
                          },
                        ]}
                      />
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </SectionCard>

        <SectionCard
          title="Unallocated cost"
          description={r ? `Biggest groups with neither a team nor an Opsvorn service, ${shortDay(r.from)} – ${shortDay(r.to)}` : 'Biggest groups with neither a team nor an Opsvorn service'}
          bodyClassName="p-0"
        >
          {report.error ? (
            <ErrorState error={report.error} onRetry={() => void report.refetch()} />
          ) : !r ? (
            <LoadingState />
          ) : !r.rows.length ? (
            <div className="px-4 py-8 text-center text-xs text-zinc-500">{r.total ? 'Every row has a team or a service.' : 'No cost in the last 30 days.'}</div>
          ) : (
            <Table>
              <THead>
                <TH>Provider</TH>
                <TH>Account</TH>
                <TH>Cloud service</TH>
                <TH className="text-right">Cost</TH>
                <TH className="text-right">Resources</TH>
                <TH>Tags seen</TH>
                {responder && <TH className="w-28" />}
              </THead>
              <tbody>
                {r.rows.map((row) => (
                  <TR key={`${row.provider}|${row.account}|${row.service}`}>
                    <TD className="text-zinc-300">{providerLabel(row.provider)}</TD>
                    <TD>
                      <div className="text-zinc-200">{row.accountName || row.account || '—'}</div>
                      {row.accountName && <div className="font-mono text-[11px] text-zinc-500">{row.account}</div>}
                    </TD>
                    <TD className="text-zinc-300">{row.service || '—'}</TD>
                    <TD className="tabular text-right font-medium text-zinc-100">{money(row.cost)}</TD>
                    <TD className="tabular text-right text-zinc-400">{formatNumber(row.resources)}</TD>
                    <TD>
                      <div className="flex max-w-64 flex-wrap gap-1">
                        {row.tagKeys.slice(0, 5).map((k) => (
                          <button
                            key={k}
                            type="button"
                            disabled={!responder}
                            title={responder ? `New rule: take the team from tag "${k}"` : undefined}
                            onClick={() => setEditing({ draft: tagRuleDraft(k, '') })}
                            className="cursor-pointer rounded border border-zinc-700/70 bg-zinc-800/60 px-1.5 py-px font-mono text-[11px] text-zinc-300 hover:border-zinc-500 disabled:cursor-default"
                          >
                            {k}
                          </button>
                        ))}
                        {!row.tagKeys.length && <span className="text-xs text-zinc-600">Untagged</span>}
                      </div>
                    </TD>
                    {responder && (
                      <TD className="text-right">
                        <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setEditing({ draft: assignDraft(row) })}>
                          Assign
                        </Button>
                      </TD>
                    )}
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
      </div>
      {editing && <RuleEditor rule={editing.rule} draft={editing.draft} onClose={() => setEditing(null)} />}
    </>
  );
}

function tagRuleDraft(teamTag: string, serviceTag: string): CostRuleInput {
  return {
    name: serviceTag ? 'Team and service from tags' : `Team from tag "${teamTag}"`,
    enabled: true,
    match: {},
    action: { type: 'from_tag', ...(teamTag ? { teamTag } : {}), ...(serviceTag ? { serviceTag } : {}) },
  };
}

function assignDraft(row: CostUnallocatedRow): CostRuleInput {
  return {
    name: `${row.accountName || row.account} ${row.service}`.trim(),
    enabled: true,
    match: { providers: [row.provider], ...(row.account ? { accounts: [row.account] } : {}), ...(row.service ? { services: [row.service] } : {}) },
    action: { type: 'assign', team: '' },
  };
}

// ---------------------------------------------------------------- summaries

function Chip({ children }: { children: ReactNode }) {
  return <span className="rounded border border-zinc-700/60 bg-zinc-800/50 px-1.5 py-px text-[11px] text-zinc-300">{children}</span>;
}

const list = (values: string[] | undefined, max = 3) => (values?.length ? (values.length > max ? `${values.slice(0, max).join(', ')} +${values.length - max}` : values.join(', ')) : '');

function MatchSummary({ match }: { match: CostRuleMatch }) {
  const parts: ReactNode[] = [];
  if (match.providers?.length) parts.push(<Chip key="p">Provider: {list(match.providers.map(providerLabel))}</Chip>);
  if (match.accounts?.length) parts.push(<Chip key="a">Account: {list(match.accounts)}</Chip>);
  if (match.services?.length) parts.push(<Chip key="s">Service: {list(match.services)}</Chip>);
  if (match.categories?.length) parts.push(<Chip key="c">Category: {list(match.categories)}</Chip>);
  if (match.regions?.length) parts.push(<Chip key="r">Region: {list(match.regions)}</Chip>);
  if (match.chargeCategories?.length) parts.push(<Chip key="cc">Charge: {list(match.chargeCategories)}</Chip>);
  for (const t of match.tags ?? []) parts.push(<Chip key={`t-${t.key}`}>{t.values?.length ? `${t.key}: ${list(t.values)}` : `has tag ${t.key}`}</Chip>);
  if (match.resource) parts.push(<Chip key="res">Resource {match.resource}</Chip>);
  if (match.usageType) parts.push(<Chip key="u">Usage {match.usageType}</Chip>);
  return parts.length ? <>{parts}</> : <span className="text-zinc-500">Every row</span>;
}

function ActionSummary({ action, services }: { action: CostRuleAction; services: Map<string, string> }) {
  const b = (s: string) => <span className="font-medium text-zinc-200">{s}</span>;
  if (action.type === 'assign') {
    return (
      <span>
        {action.team && <>Team {b(action.team)}</>}
        {action.team && action.serviceId && ', '}
        {action.serviceId && <>service {b(services.get(action.serviceId) ?? 'unknown service')}</>}
      </span>
    );
  }
  if (action.type === 'from_tag') {
    return (
      <span>
        {action.teamTag && <>Team from tag {b(action.teamTag)}</>}
        {action.teamTag && action.serviceTag && ', '}
        {action.serviceTag && <>service from tag {b(action.serviceTag)}</>}
      </span>
    );
  }
  const names = action.targets.map((t) => (action.dimension === 'service' ? (services.get(t) ?? 'unknown') : t));
  const total = (action.weights ?? []).reduce((a, w) => a + w, 0);
  const shares = action.mode === 'fixed' && total ? names.map((n, i) => `${n} ${Math.round(((action.weights?.[i] ?? 0) / total) * 100)}%`) : names;
  return (
    <span>
      Split {action.dimension === 'service' ? 'by Opsvorn service' : 'by team'} {COST_SPLIT_MODE_LABELS[action.mode].toLowerCase()}: {b(list(shares, 4))}
    </span>
  );
}

// ---------------------------------------------------------------- editor

function cleanMatch(m: CostRuleMatch): CostRuleMatch {
  const out: CostRuleMatch = {};
  for (const k of ['providers', 'accounts', 'services', 'categories', 'regions', 'chargeCategories'] as const) if (m[k]?.length) out[k] = m[k];
  const tags = (m.tags ?? []).filter((t) => t.key.trim()).map((t) => ({ key: t.key.trim(), ...(t.values?.length ? { values: t.values } : {}) }));
  if (tags.length) out.tags = tags;
  if (m.resource?.trim()) out.resource = m.resource.trim();
  if (m.usageType?.trim()) out.usageType = m.usageType.trim();
  return out;
}

const DEFAULT_QUERY: TelemetryQuery = { source: 'metrics', query: '' };

function RuleEditor({ rule, draft, onClose }: { rule?: CostRule; draft?: CostRuleInput; onClose: () => void }) {
  const init = rule ?? draft;
  const a = init?.action;
  const [name, setName] = useState(init?.name ?? '');
  const [enabled, setEnabled] = useState(init?.enabled ?? true);
  const [match, setMatch] = useState<CostRuleMatch>(init?.match ?? {});
  const [type, setType] = useState<CostRuleAction['type']>(a?.type ?? 'assign');
  const [team, setTeam] = useState(a?.type === 'assign' ? (a.team ?? '') : '');
  const [serviceId, setServiceId] = useState<string | null>(a?.type === 'assign' ? (a.serviceId ?? null) : null);
  const [teamTag, setTeamTag] = useState(a?.type === 'from_tag' ? (a.teamTag ?? '') : 'team');
  const [serviceTag, setServiceTag] = useState(a?.type === 'from_tag' ? (a.serviceTag ?? '') : '');
  const [dimension, setDimension] = useState<'team' | 'service'>(a?.type === 'split' ? a.dimension : 'team');
  const [mode, setMode] = useState<CostSplitMode>(a?.type === 'split' ? a.mode : 'even');
  const [targets, setTargets] = useState<string[]>(a?.type === 'split' ? a.targets : []);
  const [weights, setWeights] = useState<number[]>(a?.type === 'split' ? (a.weights ?? []) : []);
  const [query, setQuery] = useState<TelemetryQuery>(a?.type === 'split' && a.query ? a.query : DEFAULT_QUERY);
  const [groupTag, setGroupTag] = useState(a?.type === 'split' ? (a.query?.groupBy?.[0] ?? '') : '');
  const [more, setMore] = useState(Boolean(init && (init.match.categories || init.match.regions || init.match.chargeCategories || init.match.tags || init.match.resource || init.match.usageType)));

  const range = useRecentRange();
  const teams = useCostValues({ ...range, dimension: 'team' });
  const teamSuggestions = (teams.data?.values ?? []).map((v) => v.value).filter(Boolean);
  const tagKeys = useCostTagKeys();
  const tagSuggestions = (tagKeys.data?.keys ?? []).map((k) => k.key);
  const services = useServices();

  const cleaned = useMemo(() => cleanMatch(match), [match]);
  const debounced = useDebounced(cleaned, 400);
  const preview = useRulePreview(debounced);

  const action = (): CostRuleAction => {
    if (type === 'assign') return { type, ...(team.trim() ? { team: team.trim() } : {}), ...(serviceId ? { serviceId } : {}) };
    if (type === 'from_tag') return { type, ...(teamTag.trim() ? { teamTag: teamTag.trim() } : {}), ...(serviceTag.trim() ? { serviceTag: serviceTag.trim() } : {}) };
    return {
      type: 'split',
      dimension,
      mode,
      targets,
      ...(mode === 'fixed' ? { weights: targets.map((_, i) => weights[i] ?? 0) } : {}),
      ...(mode === 'proportional_metric'
        ? { query: { ...query, groupBy: query.source !== 'metrics' && groupTag.trim() ? [groupTag.trim()] : undefined } }
        : {}),
    };
  };

  const problem = (() => {
    if (!name.trim()) return 'Give the rule a name';
    if (type === 'assign' && !team.trim() && !serviceId) return 'Choose a team, an Opsvorn service or both';
    if (type === 'from_tag' && !teamTag.trim() && !serviceTag.trim()) return 'Name the tag holding the team, the service or both';
    if (type === 'split') {
      if (!targets.length) return 'Add the split targets';
      if (mode === 'fixed' && !targets.some((_, i) => (weights[i] ?? 0) > 0)) return 'Give the targets their percentages';
      if (mode === 'proportional_metric' && !query.query.trim()) return 'Write the telemetry query';
    }
    return null;
  })();

  const save = useAction(
    () => {
      const body: CostRuleInput = { name: name.trim(), enabled, match: cleaned, action: action() };
      return rule ? costApi.updateRule(rule.id, body) : costApi.createRule(body);
    },
    { invalidate: [['cost']], success: rule ? 'Rule saved and costs re-allocated' : 'Rule created and costs re-allocated', onSuccess: onClose },
  );

  const setList = (key: 'providers' | 'accounts' | 'services' | 'categories' | 'regions' | 'chargeCategories') => (v: string[]) => setMatch((m) => ({ ...m, [key]: v }));
  const tags = match.tags ?? [];
  const setTags = (next: NonNullable<CostRuleMatch['tags']>) => setMatch((m) => ({ ...m, tags: next }));
  const weightTotal = targets.reduce((sum, _, i) => sum + (weights[i] ?? 0), 0);

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Split />}
      title={rule ? 'Edit allocation rule' : 'New allocation rule'}
      description="The rule applies to the rows its conditions match that earlier rules have not already allocated."
      footer={
        <>
          {problem && <span className="mr-auto text-xs text-zinc-500">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={Boolean(problem)}>
            {rule ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <FormGrid cols={2}>
          <Field label="Name" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Shared networking" />
          </Field>
          <div className="flex items-end pb-1">
            <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Disabled rules are skipped" />
          </div>
        </FormGrid>

        <div className="rounded-lg border border-zinc-800 p-4">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h3 className="text-[13px] font-semibold text-zinc-100">Applies to</h3>
            <span className="tabular text-xs text-zinc-500">
              {preview.data
                ? preview.data.rows
                  ? `Matches ${formatNumber(preview.data.rows)} rows, ${money(preview.data.cost)} in the last 30 days`
                  : 'Matches no rows in the last 30 days'
                : preview.isFetching
                  ? 'Counting…'
                  : ''}
            </span>
          </div>
          <FormGrid cols={3}>
            <Field label="Providers">
              <DimensionValuesSelect dimension="provider" value={match.providers ?? []} onChange={setList('providers')} />
            </Field>
            <Field label="Accounts" hint="Ids or names">
              <DimensionValuesSelect dimension="account" value={match.accounts ?? []} onChange={setList('accounts')} />
            </Field>
            <Field label="Cloud services">
              <DimensionValuesSelect dimension="service" value={match.services ?? []} onChange={setList('services')} />
            </Field>
          </FormGrid>
          {more ? (
            <div className="mt-4 space-y-4">
              <FormGrid cols={3}>
                <Field label="Service categories">
                  <DimensionValuesSelect dimension="category" value={match.categories ?? []} onChange={setList('categories')} />
                </Field>
                <Field label="Regions">
                  <DimensionValuesSelect dimension="region" value={match.regions ?? []} onChange={setList('regions')} />
                </Field>
                <Field label="Charge types">
                  <DimensionValuesSelect dimension="charge_category" value={match.chargeCategories ?? []} onChange={setList('chargeCategories')} />
                </Field>
              </FormGrid>
              <FormGrid cols={2}>
                <Field label="Resource" hint="Glob on the resource id, e.g. arn:aws:ec2:*:instance/i-0*">
                  <Input mono value={match.resource ?? ''} onChange={(e) => setMatch((m) => ({ ...m, resource: e.target.value }))} placeholder="*" />
                </Field>
                <Field label="Usage type" hint="Glob, e.g. *NatGateway*">
                  <Input mono value={match.usageType ?? ''} onChange={(e) => setMatch((m) => ({ ...m, usageType: e.target.value }))} placeholder="*" />
                </Field>
              </FormGrid>
              <Field label="Tags" hint="Each tag must be present; with values, it must have one of them.">
                <div className="flex flex-col gap-2">
                  {tags.map((t, i) => (
                    <div key={i} className="flex items-start gap-2">
                      <Input
                        mono
                        className="w-48 shrink-0"
                        list="cost-tag-keys"
                        value={t.key}
                        placeholder="env"
                        onChange={(e) => setTags(tags.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))}
                      />
                      <div className="min-w-0 flex-1">
                        <TagInput value={t.values ?? []} onChange={(v) => setTags(tags.map((x, j) => (j === i ? { ...x, values: v } : x)))} placeholder="Any value" />
                      </div>
                      <IconButton label="Remove tag condition" onClick={() => setTags(tags.filter((_, j) => j !== i))}>
                        <Trash2 />
                      </IconButton>
                    </div>
                  ))}
                  <datalist id="cost-tag-keys">
                    {tagSuggestions.map((k) => (
                      <option key={k} value={k} />
                    ))}
                  </datalist>
                  <div>
                    <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setTags([...tags, { key: '' }])}>
                      Add tag condition
                    </Button>
                  </div>
                </div>
              </Field>
            </div>
          ) : (
            <button type="button" className="mt-3 cursor-pointer text-xs text-accent-300 hover:text-accent-200" onClick={() => setMore(true)}>
              More conditions: categories, regions, charge types, tags, resources, usage types
            </button>
          )}
        </div>

        <div className="rounded-lg border border-zinc-800 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-[13px] font-semibold text-zinc-100">Then</h3>
            <SegmentedControl
              size="sm"
              value={type}
              onChange={setType}
              options={[
                { value: 'assign', label: 'Assign' },
                { value: 'from_tag', label: 'Read tags' },
                { value: 'split', label: 'Split shared cost' },
              ]}
            />
          </div>
          {type === 'assign' && (
            <FormGrid cols={2}>
              <Field label="Team">
                <Input list="cost-team-names" value={team} onChange={(e) => setTeam(e.target.value)} placeholder="platform" />
                <datalist id="cost-team-names">
                  {teamSuggestions.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </Field>
              <Field label="Opsvorn service">
                <ServiceSelect value={serviceId} onChange={setServiceId} placeholder="No service" />
              </Field>
            </FormGrid>
          )}
          {type === 'from_tag' && (
            <FormGrid cols={2}>
              <Field label="Team tag" hint="Rows without the tag fall through to later rules.">
                <Input mono list="cost-tag-keys-action" value={teamTag} onChange={(e) => setTeamTag(e.target.value)} placeholder="team" />
              </Field>
              <Field label="Service tag" hint="Values are matched to Opsvorn service names (or slugs and ids).">
                <Input mono list="cost-tag-keys-action" value={serviceTag} onChange={(e) => setServiceTag(e.target.value)} placeholder="service" />
              </Field>
              <datalist id="cost-tag-keys-action">
                {tagSuggestions.map((k) => (
                  <option key={k} value={k} />
                ))}
              </datalist>
            </FormGrid>
          )}
          {type === 'split' && (
            <div className="space-y-4">
              <FormGrid cols={2}>
                <Field label="Split between">
                  <SegmentedControl
                    value={dimension}
                    onChange={(d) => {
                      setDimension(d);
                      setTargets([]);
                      setWeights([]);
                    }}
                    options={[
                      { value: 'team', label: 'Teams' },
                      { value: 'service', label: 'Opsvorn services' },
                    ]}
                  />
                </Field>
                <Field label="How">
                  <Select value={mode} onChange={(e) => setMode(e.target.value as CostSplitMode)} options={COST_SPLIT_MODES.map((m) => ({ value: m, label: COST_SPLIT_MODE_LABELS[m] }))} />
                </Field>
              </FormGrid>
              <Field label="Targets" hint={mode === 'proportional_cost' ? "Each target's share follows its direct (already allocated) cost that day." : undefined}>
                {dimension === 'team' ? (
                  <TagInput value={targets} onChange={setTargets} suggestions={teamSuggestions} placeholder="Add a team…" />
                ) : (
                  <MultiSelect options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))} value={targets} onChange={setTargets} placeholder="Choose services…" />
                )}
              </Field>
              {mode === 'fixed' && targets.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {targets.map((t, i) => {
                    const label = dimension === 'service' ? (services.data?.find((s) => s.id === t)?.name ?? t) : t;
                    const w = weights[i] ?? 0;
                    return (
                      <div key={t} className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-300">{label}</span>
                        <NumberInput
                          className="w-28"
                          inputSize="sm"
                          min={0}
                          step={1}
                          suffix="%"
                          value={weights[i] ?? null}
                          onChange={(v) => setWeights(targets.map((_, j) => (j === i ? (v ?? 0) : (weights[j] ?? 0))))}
                        />
                        <span className="tabular w-12 text-right text-xs text-zinc-500">{weightTotal ? `${Math.round((w / weightTotal) * 100)}%` : '—'}</span>
                      </div>
                    );
                  })}
                  {weightTotal > 0 && Math.round(weightTotal) !== 100 && <div className="text-xs text-zinc-500 sm:col-span-2">Weights add up to {weightTotal}; shares are normalized.</div>}
                </div>
              )}
              {mode === 'proportional_metric' && (
                <Field
                  label="Telemetry query"
                  hint={
                    query.source === 'metrics'
                      ? 'Group with "by {tag}" whose values name the targets, e.g. sum:http.requests{env:prod} by {team}.'
                      : 'Daily totals per target weight the split; days without data split evenly.'
                  }
                >
                  <TelemetryQueryEditor value={query} onChange={setQuery} groupTag={groupTag} onGroupTag={query.source === 'metrics' ? undefined : setGroupTag} />
                </Field>
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
