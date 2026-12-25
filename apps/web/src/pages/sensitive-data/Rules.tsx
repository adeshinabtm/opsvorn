// Rules tab: the ordered scanner rules with toggles, reordering and 24-hour findings.
import { SDS_LIBRARY, type SdsRuleInfo } from '@shared/pipelines';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, BookOpen, EyeOff, MoreHorizontal, Pencil, Plus, ScrollText, ShieldCheck, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Menu, type MenuItem } from '../../components/overlay';
import { Badge, ButtonLink, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Num, QueryText, SignalBadge, Switch } from '../pipelines/common';
import { SDS_KEYS, sdsApi, useSdsRules } from './api';
import { ActionBadge, actionDetail, PatternLabel, ruleLogsHref, SdsHeader, targetsSummary, useSdsHref } from './common';

export function RulesTab() {
  useDocumentTitle('Sensitive data scanner');
  const admin = useCan('admin');
  const rules = useSdsRules();
  const href = useSdsHref();
  const list = rules.data ?? [];
  const enabled = list.filter((r) => r.enabled);
  const findings = list.reduce((n, r) => n + r.findings24h, 0);
  const top = [...list].sort((a, b) => b.findings24h - a.findings24h)[0];

  return (
    <>
      <SdsHeader
        tab="rules"
        actions={
          admin && list.length > 0 ? (
            <ButtonLink to="/sensitive-data/rules/new" size="sm" variant="primary" icon={<Plus />}>
              New rule
            </ButtonLink>
          ) : undefined
        }
      />
      {rules.error && !rules.data ? (
        <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
      ) : rules.isLoading ? (
        <Card>
          <LoadingState label="Loading rules…" />
        </Card>
      ) : list.length === 0 ? (
        <Card>
          <EmptyState
            icon={<EyeOff />}
            title="No scanner rules yet"
            description="Rules find card numbers, secrets and personal data in logs and spans as they arrive, and redact, mask or hash them before anything is stored, archived or forwarded."
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <ButtonLink to={href('library')} size="sm" variant="primary" icon={<BookOpen />}>
                  Browse the library
                </ButtonLink>
                {admin && (
                  <ButtonLink to="/sensitive-data/rules/new" size="sm" icon={<Plus />}>
                    Custom rule
                  </ButtonLink>
                )}
              </div>
            }
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Enabled rules" icon={<ShieldCheck />} value={`${enabled.length} / ${list.length}`} sub={enabled.length === list.length ? 'All rules are on' : `${list.length - enabled.length} turned off`} />
            <Stat
              label="Findings · 24h"
              icon={<EyeOff />}
              value={formatCompact(findings)}
              tone={findings > 0 ? 'accent' : undefined}
              sub="Matches across logs and spans"
              to={href('findings')}
            />
            <Stat
              label="Most frequent"
              icon={<ScrollText />}
              value={<span className="block truncate text-lg">{top && top.findings24h > 0 ? top.name : '—'}</span>}
              sub={top && top.findings24h > 0 ? `${pluralize(top.findings24h, 'finding')} in 24 hours` : 'No findings in 24 hours'}
              to={top && top.findings24h > 0 ? `/sensitive-data/rules/${top.id}` : undefined}
            />
            <Stat label="Library" icon={<BookOpen />} value={`${SDS_LIBRARY.length} patterns`} sub="Cards, keys, tokens, personal data" to={href('library')} />
          </div>
          <RuleTable list={list} admin={admin} />
          <p className="px-1 text-xs text-zinc-500">
            Rules run on every log and span before pipelines, indexing, archives and forwarding. When matches overlap, the one that starts first wins, then the longer one, then
            the rule higher in this list. Matched events get a <code className="rounded bg-zinc-900 px-1 font-mono text-[11px] text-zinc-300">sensitive_data</code> tag listing the rules.
          </p>
        </div>
      )}
    </>
  );
}

function RuleTable({ list, admin }: { list: SdsRuleInfo[]; admin: boolean }) {
  const qc = useQueryClient();
  const navigate = useNavigate();

  const reorder = useMutation({
    mutationFn: (ids: string[]) => sdsApi.reorder(ids),
    onMutate: async (ids) => {
      await qc.cancelQueries({ queryKey: SDS_KEYS.rules, exact: true });
      const previous = qc.getQueryData<SdsRuleInfo[]>(SDS_KEYS.rules);
      if (previous) {
        const byId = new Map(previous.map((r) => [r.id, r]));
        qc.setQueryData<SdsRuleInfo[]>(
          SDS_KEYS.rules,
          ids.flatMap((id, position) => {
            const r = byId.get(id);
            return r ? [{ ...r, position }] : [];
          }),
        );
      }
      return { previous };
    },
    onError: (err, _ids, context) => {
      if (context?.previous) qc.setQueryData(SDS_KEYS.rules, context.previous);
      toast.error(errorMessage(err));
    },
    onSuccess: (updated) => qc.setQueryData(SDS_KEYS.rules, updated),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => sdsApi.update(id, { enabled }),
    onMutate: async ({ id, enabled }) => {
      await qc.cancelQueries({ queryKey: SDS_KEYS.rules, exact: true });
      qc.setQueryData<SdsRuleInfo[]>(SDS_KEYS.rules, (old) => old?.map((r) => (r.id === id ? { ...r, enabled } : r)));
    },
    onError: (err) => toast.error(errorMessage(err)),
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: SDS_KEYS.rules, exact: true });
      void qc.invalidateQueries({ queryKey: SDS_KEYS.rule(id) });
    },
  });

  const remove = useMutation({
    mutationFn: (r: SdsRuleInfo) => sdsApi.remove(r.id),
    onSuccess: (_d, r) => {
      qc.setQueryData<SdsRuleInfo[]>(SDS_KEYS.rules, (old) => old?.filter((x) => x.id !== r.id));
      void qc.invalidateQueries({ queryKey: SDS_KEYS.rules, exact: true });
      toast.success(`Deleted “${r.name}”`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const ids = list.map((r) => r.id);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= ids.length || from === to) return;
    const next = [...ids];
    const [id] = next.splice(from, 1);
    next.splice(to, 0, id!);
    reorder.mutate(next);
  };

  const askDelete = async (r: SdsRuleInfo) => {
    const ok = await confirmDialog({
      title: `Delete “${r.name}”?`,
      message: 'New events are no longer scanned for this pattern. Events already stored keep their redactions, and past findings stay in the findings report.',
      confirmLabel: 'Delete rule',
      danger: true,
    });
    if (ok) remove.mutate(r);
  };

  return (
    <Card>
      <Table>
        <THead>
          <TH className="w-10 text-right">#</TH>
          <TH className="w-10">
            <span className="sr-only">Enabled</span>
          </TH>
          <TH>Rule</TH>
          <TH>Applies to</TH>
          <TH priority={3}>Scans</TH>
          <TH>Action</TH>
          <TH className="text-right">Findings · 24h</TH>
          <TH className="w-10">
            <span className="sr-only">Actions</span>
          </TH>
        </THead>
        <tbody>
          {list.map((r, i) => {
            const href = `/sensitive-data/rules/${r.id}`;
            const items: MenuItem[] = [
              { label: admin ? 'Edit' : 'View', icon: <Pencil />, href },
              { label: 'Matched logs', icon: <ScrollText />, href: ruleLogsHref(r.name) },
              ...(admin
                ? ([
                    { label: 'Move up', icon: <ArrowUp />, onClick: () => move(i, i - 1), disabled: i === 0 || reorder.isPending },
                    { label: 'Move down', icon: <ArrowDown />, onClick: () => move(i, i + 1), disabled: i === list.length - 1 || reorder.isPending },
                    'divider',
                    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void askDelete(r) },
                  ] satisfies MenuItem[])
                : []),
            ];
            return (
              <TR key={r.id} onClick={() => navigate(href)} className={r.enabled ? undefined : 'opacity-60'}>
                <TD className="text-right text-xs text-zinc-600 tabular-nums">{i + 1}</TD>
                <TD onClick={(e) => e.stopPropagation()}>
                  <Switch checked={r.enabled} onChange={(enabled) => toggle.mutate({ id: r.id, enabled })} label={r.enabled ? `Turn off ${r.name}` : `Turn on ${r.name}`} disabled={!admin} />
                </TD>
                <TD className="max-w-0 min-w-[14rem]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium text-zinc-100">{r.name}</span>
                    {!r.enabled && <Badge>Off</Badge>}
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs">
                    <PatternLabel rule={r} />
                    {r.keywords.length > 0 && (
                      <span className="shrink-0 text-zinc-500" title={r.keywords.join(', ')}>
                        near “{r.keywords[0]}”{r.keywords.length > 1 ? ` +${r.keywords.length - 1}` : ''}
                      </span>
                    )}
                  </div>
                </TD>
                <TD>
                  <div className="flex flex-wrap items-center gap-1">
                    {r.signals.map((s) => (
                      <SignalBadge key={s} signal={s} />
                    ))}
                  </div>
                  {r.scope.trim() && <QueryText query={r.scope} signal={r.signals[0] ?? 'logs'} className="mt-1 block max-w-[14rem]" />}
                </TD>
                <TD priority={3} className="max-w-[10rem] min-w-[7rem] text-xs text-zinc-400">{targetsSummary(r.targets)}</TD>
                <TD>
                  <div className="flex items-center gap-2 whitespace-nowrap">
                    <ActionBadge action={r.action} />
                    <span className="max-w-[9rem] truncate font-mono text-[11px] text-zinc-500" title={actionDetail(r)}>
                      {actionDetail(r)}
                    </span>
                  </div>
                </TD>
                <TD className="text-right">
                  <Num value={r.findings24h} className={r.findings24h ? 'text-violet-200' : undefined} />
                </TD>
                <TD onClick={(e) => e.stopPropagation()}>
                  <Menu
                    width="w-44"
                    align="right"
                    items={items}
                    trigger={({ toggle: open }) => (
                      <IconButton label={`Actions for ${r.name}`} size="sm" onClick={open}>
                        <MoreHorizontal />
                      </IconButton>
                    )}
                  />
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}
