import clsx from 'clsx';
import { ArrowDown, ArrowUp, Copy, FlaskConical, Globe, MoreHorizontal, Pencil, Plus, Split, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { RoutingRule } from '@shared/paging';
import { EmptyState, QueryState } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { pagingApi, useRules } from './api';
import { ACTION_TONE, actionText, conditionText, Eyebrow, useServiceNames } from './common';
import { draftFromRule, emptyDraft, RULE_TEMPLATES, RuleEditor, type RuleDraft } from './RuleEditor';

export default function Rules() {
  useDocumentTitle('Routing rules');
  const rules = useRules();
  const svc = useServiceNames();
  const [params, setParams] = useSearchParams();
  const scope = params.get('scope') ?? 'global';
  const serviceId = scope === 'global' ? null : scope;
  const canEdit = useCan('admin');
  const [editing, setEditing] = useState<RuleDraft | null>(null);

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rules.data ?? []) m.set(r.serviceId ?? 'global', (m.get(r.serviceId ?? 'global') ?? 0) + 1);
    return m;
  }, [rules.data]);

  const scopes = [{ id: 'global', name: 'Global rules', hint: 'Every alert, first' }, ...svc.list.map((s) => ({ id: s.id, name: s.name, hint: s.policyName ?? 'No escalation policy' }))];

  return (
    <div className="grid gap-5 lg:grid-cols-[16rem_1fr]">
      <aside className="flex flex-col gap-1">
        <Eyebrow className="px-2 pb-1">Rule sets</Eyebrow>
        {scopes.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setParams(s.id === 'global' ? {} : { scope: s.id }, { replace: true })}
            className={clsx(
              'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
              scope === s.id ? 'bg-zinc-800/80 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200',
            )}
          >
            {s.id === 'global' ? <Globe className="size-3.5 shrink-0 text-accent-300" /> : <Split className="size-3.5 shrink-0 text-zinc-500" />}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{s.name}</span>
              <span className="block truncate text-[11px] text-zinc-500">{s.hint}</span>
            </span>
            <span className={clsx('rounded-full px-1.5 py-px text-[10px] tabular', counts.get(s.id) ? 'bg-accent-500/15 text-accent-200' : 'bg-zinc-800 text-zinc-500')}>
              {counts.get(s.id) ?? 0}
            </span>
          </button>
        ))}
      </aside>

      <section className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-zinc-50">{serviceId ? svc.name(serviceId) : 'Global rules'}</h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              {serviceId
                ? 'Run after global rules for alerts on this service, top to bottom. The first match wins unless the rule keeps evaluating.'
                : 'Run first for every alert, top to bottom. Global rules can route an alert to another service before its service rules run.'}
            </p>
          </div>
          <ButtonLink to={serviceId ? `/routing/simulate?serviceId=${serviceId}` : '/routing/simulate'} size="sm" variant="secondary" icon={<FlaskConical />}>
            Simulate
          </ButtonLink>
          {canEdit && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing(emptyDraft(serviceId))}>
              New rule
            </Button>
          )}
        </div>

        <QueryState query={rules}>
          {(all) => {
            const list = all.filter((r) => (r.serviceId ?? null) === serviceId).sort((a, b) => a.position - b.position);
            if (!list.length)
              return (
                <Card className="p-5">
                  <EmptyState
                    compact
                    icon={<Split />}
                    title={serviceId ? 'No rules for this service' : 'No global rules yet'}
                    description="Alerts flow straight to the service’s escalation policy. Start from a template or write your own."
                  />
                  {canEdit && (
                    <div className="mt-4 grid gap-2 sm:grid-cols-2">
                      {RULE_TEMPLATES.filter((t) => !t.globalOnly || !serviceId).map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setEditing(t.build(serviceId))}
                          className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-accent-500/5"
                        >
                          <div className="text-[13px] font-medium text-zinc-100">{t.label}</div>
                          <div className="mt-0.5 text-[11px] text-zinc-500">{t.description}</div>
                        </button>
                      ))}
                    </div>
                  )}
                </Card>
              );
            return (
              <ol className="flex flex-col gap-2">
                {list.map((r, i) => (
                  <RuleCard
                    key={r.id}
                    rule={r}
                    index={i}
                    count={list.length}
                    canEdit={canEdit}
                    serviceName={svc.name}
                    onEdit={() => setEditing(draftFromRule(r))}
                    onDuplicate={() => setEditing(draftFromRule(r, true))}
                    order={list.map((x) => x.id)}
                  />
                ))}
              </ol>
            );
          }}
        </QueryState>
      </section>

      {editing && <RuleEditor key={editing.id ?? 'new'} initial={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function RuleCard({
  rule,
  index,
  count,
  order,
  canEdit,
  serviceName,
  onEdit,
  onDuplicate,
}: {
  rule: RoutingRule;
  index: number;
  count: number;
  order: string[];
  canEdit: boolean;
  serviceName: (id: string) => string;
  onEdit: () => void;
  onDuplicate: () => void;
}) {
  const toggle = useAction((enabled: boolean) => pagingApi.updateRule(rule.id, { enabled }), {
    invalidate: [['paging']],
    success: (_, on) => (on ? `${rule.name} enabled` : `${rule.name} disabled`),
  });
  const move = useAction(
    (dir: -1 | 1) => {
      const ids = [...order];
      const [id] = ids.splice(index, 1);
      ids.splice(index + dir, 0, id!);
      return pagingApi.reorderRules(rule.serviceId, ids);
    },
    { invalidate: [['paging']] },
  );
  const remove = useAction(() => pagingApi.deleteRule(rule.id), { invalidate: [['paging']], success: 'Rule deleted' });

  return (
    <li className={clsx('rounded-xl border bg-zinc-900/40 transition-colors', rule.enabled ? 'border-zinc-800/80' : 'border-zinc-800/50 opacity-60')}>
      <div className="flex items-start gap-3 px-4 py-3">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-[11px] font-semibold text-zinc-300 tabular">{index + 1}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={onEdit} className="cursor-pointer truncate text-left text-[13px] font-semibold text-zinc-100 hover:text-accent-200" disabled={!canEdit}>
              {rule.name}
            </button>
            {!rule.enabled && <Badge tone="neutral">Disabled</Badge>}
            {rule.continueAfter && (
              <Badge tone="sky" title="Later rules are evaluated after this one matches">
                Keeps evaluating
              </Badge>
            )}
          </div>
          {rule.description && <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500">{rule.description}</p>}
          <div className="mt-2 flex flex-col gap-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="w-10 shrink-0 font-medium text-zinc-500">{rule.conditions.length > 1 ? (rule.matchMode === 'all' ? 'If all' : 'If any') : 'If'}</span>
              {rule.conditions.length === 0 ? (
                <span className="text-zinc-400">every alert</span>
              ) : (
                rule.conditions.map((c, i) => (
                  <code key={i} className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 ring-1 ring-zinc-700/50 ring-inset">
                    {conditionText(c, serviceName)}
                  </code>
                ))
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="w-10 shrink-0 font-medium text-zinc-500">Then</span>
              {rule.actions.map((a, i) => (
                <Badge key={i} wrap tone={ACTION_TONE[a.type]}>
                  {actionText(a, serviceName)}
                </Badge>
              ))}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <div className="flex items-center gap-1">
            {canEdit && (
              <>
                <IconButton label="Move up" size="sm" disabled={index === 0 || move.isPending} onClick={() => move.mutate(-1)}>
                  <ArrowUp />
                </IconButton>
                <IconButton label="Move down" size="sm" disabled={index === count - 1 || move.isPending} onClick={() => move.mutate(1)}>
                  <ArrowDown />
                </IconButton>
                <Toggle size="sm" checked={rule.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} className="mx-1" />
                <Menu
                  trigger={({ toggle: open }) => (
                    <IconButton label="Rule actions" size="sm" onClick={open}>
                      <MoreHorizontal />
                    </IconButton>
                  )}
                  items={[
                    { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                    { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
                    'divider',
                    {
                      label: 'Delete',
                      icon: <Trash2 />,
                      danger: true,
                      onClick: async () => {
                        if (await confirmDialog({ title: `Delete ${rule.name}?`, message: 'Alerts will no longer be changed by this rule.', confirmLabel: 'Delete rule', danger: true }))
                          remove.mutate();
                      },
                    },
                  ]}
                />
              </>
            )}
          </div>
          <span className="text-[11px] text-zinc-500 tabular" title={rule.lastMatchedAt ? `Last matched ${relativeTime(rule.lastMatchedAt)}` : undefined}>
            {rule.hits ? `${pluralize(rule.hits, 'match', 'matches')} · ${relativeTime(rule.lastMatchedAt)}` : 'No matches yet'}
          </span>
        </div>
      </div>
      {index === 0 && rule.serviceId === null && rule.actions.some((a) => a.type === 'route') && (
        <div className="border-t border-zinc-800/70 px-4 py-1.5 text-[11px] text-zinc-500">
          Routed alerts continue with the target service’s rules. <Link to="/routing/simulate" className="text-accent-300 hover:text-accent-200">Try one in the simulator</Link>.
        </div>
      )}
    </li>
  );
}
