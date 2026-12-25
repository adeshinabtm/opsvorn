import clsx from 'clsx';
import { ArrowDown, ArrowUp, Combine, Copy, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { CORRELATION_LINK_INFO, CORRELATION_LINKS, CORRELATION_PAGING_INFO, type CorrelationLink, type CorrelationRule } from '@shared/correlation';
import { EmptyState, QueryState } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { conditionText, useServiceNames } from '../routing/common';
import { correlationApi, useCorrelationRules } from './api';
import { linkFieldLabel, ruleSentence } from './common';
import { draftFromRule, emptyDraft, RULE_TEMPLATES, RuleEditor, type RuleDraft } from './RuleEditor';

export default function Rules() {
  useDocumentTitle('Correlation rules');
  const rules = useCorrelationRules();
  const canEdit = useCan('admin');
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<RuleDraft | null>(null);

  // Links from other pages open the editor: ?new=<link> or ?edit=<rule id>.
  const wanted = params.get('new');
  const editId = params.get('edit');
  useEffect(() => {
    if (!canEdit || (!wanted && !(editId && rules.data))) return;
    const rule = rules.data?.find((r) => r.id === editId);
    if (rule) setEditing(draftFromRule(rule));
    else if (wanted) setEditing(emptyDraft((CORRELATION_LINKS as readonly string[]).includes(wanted) ? (wanted as CorrelationLink) : 'dependencies'));
    setParams({}, { replace: true });
  }, [canEdit, wanted, editId, rules.data, setParams]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 basis-72 text-xs text-zinc-500">
          Every new alert is checked against these rules from top to bottom, after the routing rules have run. The first rule that finds a related open alert decides.
        </p>
        {canEdit && (rules.data?.length ?? 0) > 0 && (
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing(emptyDraft('dependencies'))}>
            New rule
          </Button>
        )}
      </div>
      <QueryState query={rules}>
        {(list) =>
          list.length ? (
            <ol className="flex flex-col gap-2">
              {list.map((r, i) => (
                <RuleCard key={r.id} rule={r} index={i} order={list.map((x) => x.id)} canEdit={canEdit} onEdit={() => setEditing(draftFromRule(r))} onDuplicate={() => setEditing(draftFromRule(r, true))} />
              ))}
            </ol>
          ) : (
            <Card className="p-5">
              <EmptyState compact icon={<Combine />} title="No correlation rules yet" description={canEdit ? 'Every alert pages by itself. Start with the case you know best.' : 'Every alert pages by itself. An admin can add rules.'} />
              {canEdit && (
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {RULE_TEMPLATES.map((t) => (
                    <button
                      key={t.link}
                      type="button"
                      onClick={() => setEditing(emptyDraft(t.link))}
                      className="focus-ring cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-accent-500/5"
                    >
                      <div className="text-[13px] font-medium text-zinc-100">{t.title}</div>
                      <div className="mt-0.5 text-xs text-zinc-500">{t.description}</div>
                    </button>
                  ))}
                </div>
              )}
            </Card>
          )
        }
      </QueryState>
      {editing && <RuleEditor key={editing.id ?? `new-${editing.link}`} initial={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function RuleCard({ rule, index, order, canEdit, onEdit, onDuplicate }: { rule: CorrelationRule; index: number; order: string[]; canEdit: boolean; onEdit: () => void; onDuplicate: () => void }) {
  const svc = useServiceNames();
  const invalidate = [['correlations']];
  const toggle = useAction(
    (enabled: boolean) => {
      const { id: _id, position: _p, source: _s, hits: _h, lastMatchedAt: _l, createdAt: _c, updatedAt: _u, ...input } = rule;
      return correlationApi.updateRule(rule.id, { ...input, enabled });
    },
    { invalidate, success: (_, on) => (on ? `${rule.name} is on` : `${rule.name} is off`) },
  );
  const move = useAction(
    (dir: -1 | 1) => {
      const ids = [...order];
      const [id] = ids.splice(index, 1);
      ids.splice(index + dir, 0, id!);
      return correlationApi.reorderRules(ids);
    },
    { invalidate },
  );
  const remove = useAction(() => correlationApi.deleteRule(rule.id), { invalidate, success: 'Rule deleted' });

  return (
    <li className={clsx('rounded-xl border bg-zinc-900/40 px-4 py-3 transition-colors', rule.enabled ? 'border-zinc-800/80' : 'border-zinc-800/50 opacity-60')}>
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-[11px] font-semibold text-zinc-300 tabular">{index + 1}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {canEdit ? (
              <button type="button" onClick={onEdit} className="focus-ring min-w-0 cursor-pointer truncate rounded text-left text-[13px] font-semibold text-zinc-100 hover:text-accent-200">
                {rule.name}
              </button>
            ) : (
              <span className="min-w-0 truncate text-[13px] font-semibold text-zinc-100">{rule.name}</span>
            )}
            {!rule.enabled && <Badge tone="neutral">Off</Badge>}
            {rule.source === 'learned' && (
              <Badge tone="violet" title="Made from a pattern found in the alert history">
                Learned
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">{rule.description || ruleSentence(rule)}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Badge tone="sky">{CORRELATION_LINK_INFO[rule.link].label}</Badge>
            {rule.fields.map((f) => (
              <Badge key={f} tone="neutral">
                {linkFieldLabel(f)}
              </Badge>
            ))}
            {rule.members.slice(0, 3).map((m) => (
              <Badge key={m.signature} tone="neutral" className="max-w-56">
                <span className="truncate" title={m.label}>
                  {m.label || m.signature}
                </span>
              </Badge>
            ))}
            {rule.members.length > 3 && <span className="text-[11px] text-zinc-500">+{rule.members.length - 3}</span>}
            {rule.conditions.map((c, i) => (
              <code key={i} className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 ring-1 ring-zinc-700/50 ring-inset">
                {conditionText(c, svc.name)}
              </code>
            ))}
            <Badge tone="neutral">{rule.windowMinutes} min</Badge>
            <Badge tone={rule.paging === 'all' ? 'neutral' : 'emerald'}>{CORRELATION_PAGING_INFO[rule.paging].label}</Badge>
          </div>
        </div>
        {canEdit && (
          <div className="flex shrink-0 items-center gap-1">
            <span className="hidden items-center gap-1 sm:flex">
              <IconButton label="Move up" size="sm" disabled={index === 0 || move.isPending} onClick={() => move.mutate(-1)}>
                <ArrowUp />
              </IconButton>
              <IconButton label="Move down" size="sm" disabled={index === order.length - 1 || move.isPending} onClick={() => move.mutate(1)}>
                <ArrowDown />
              </IconButton>
            </span>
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
                { label: 'Move up', icon: <ArrowUp />, onClick: () => move.mutate(-1), disabled: index === 0 },
                { label: 'Move down', icon: <ArrowDown />, onClick: () => move.mutate(1), disabled: index === order.length - 1 },
                'divider',
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    if (await confirmDialog({ title: `Delete ${rule.name}?`, message: 'New alerts are no longer grouped by this rule. Groups that exist stay.', confirmLabel: 'Delete rule', danger: true })) remove.mutate();
                  },
                },
              ]}
            />
          </div>
        )}
      </div>
      <div className="mt-2 pl-9 text-[11px] text-zinc-500 tabular">{rule.hits ? `${pluralize(rule.hits, 'alert')} grouped, last ${relativeTime(rule.lastMatchedAt)}` : 'Has not grouped an alert yet'}</div>
    </li>
  );
}
