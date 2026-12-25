import { clsx } from 'clsx';
import { AlertTriangle, Copy, Download, MoreHorizontal, Pencil, Play, Plus, RotateCcw, ShieldCheck, Trash2, Upload, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { SIEM_PACKS, SIEM_RULE_TYPES, SIEM_RULE_TYPE_META, SIEM_SEVERITY_RANK, type SiemRule } from '@shared/siem';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { errorMessage } from '../../lib/api';
import { formatCompact, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { siemApi, useCloneRule, useDeleteRule, useEnableRule, useImportRules, useRestoreDefault, useRunRule, useSiemRules, type RuleImportResult } from './api';
import { formatDurationMs, MitreTag, rulePath, RuleTypeBadge, SecurityHeader, SeverityBadge, tacticName, techniqueName, useParam } from './common';

type EnabledFilter = 'all' | 'enabled' | 'disabled';
type Sort = 'signals' | 'name' | 'severity' | 'updated';

const PACK_NAMES: Record<string, string> = Object.fromEntries(SIEM_PACKS.map((p) => [p.id, p.name]));

export default function RulesPage() {
  useDocumentTitle('Detection rules');
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const rules = useSiemRules();
  const [, setParams] = useSearchParams();
  const [q, setQ] = useParam('q');
  const [enabled, setEnabled] = useParam('enabled', 'all');
  const [type, setType] = useParam('type');
  const [pack, setPack] = useParam('pack');
  const [sort, setSort] = useParam('sort', 'signals');
  const [technique] = useParam('technique');
  const [tactic] = useParam('tactic');
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);

  const enable = useEnableRule();
  const clone = useCloneRule((r) => navigate(rulePath(r.id)));
  const del = useDeleteRule();
  const restore = useRestoreDefault();
  const run = useRunRule();

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = (rules.data ?? []).filter((r) => {
      if (enabled === 'enabled' && !r.enabled) return false;
      if (enabled === 'disabled' && r.enabled) return false;
      if (type && r.type !== type) return false;
      if (pack === 'custom' ? r.builtin || r.pack : pack && r.pack !== pack) return false;
      if (technique && (r.technique !== technique || (tactic && r.tactic && r.tactic !== tactic))) return false;
      if (!technique && tactic && r.tactic !== tactic) return false;
      if (needle) {
        const hay = [r.name, r.description, r.technique, r.tactic, techniqueName(r.technique), tacticName(r.tactic), ...r.tags].join(' ').toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    const cmp: Record<Sort, (a: SiemRule, b: SiemRule) => number> = {
      signals: (a, b) => (b.stats?.signals7d ?? 0) - (a.stats?.signals7d ?? 0) || Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name),
      name: (a, b) => a.name.localeCompare(b.name),
      severity: (a, b) => SIEM_SEVERITY_RANK[b.severity] - SIEM_SEVERITY_RANK[a.severity] || a.name.localeCompare(b.name),
      updated: (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    };
    return list.sort(cmp[(sort as Sort) in cmp ? (sort as Sort) : 'signals']);
  }, [rules.data, q, enabled, type, pack, technique, tactic, sort]);

  const counts = useMemo(() => {
    const all = rules.data ?? [];
    return { all: all.length, enabled: all.filter((r) => r.enabled).length, disabled: all.filter((r) => !r.enabled).length };
  }, [rules.data]);

  const clearMitre = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('technique');
        next.delete('tactic');
        return next;
      },
      { replace: true },
    );

  const download = async (ids?: string[]) => {
    setExporting(true);
    try {
      const doc = await siemApi.exportRules(ids);
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `opsvorn-siem-rules-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`Exported ${doc.rules.length} rule${doc.rules.length === 1 ? '' : 's'}`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const remove = async (r: SiemRule) => {
    const ok = await confirmDialog({
      title: `Delete “${r.name}”?`,
      message: 'Its signals are kept. This cannot be undone.',
      confirmLabel: 'Delete rule',
      danger: true,
    });
    if (ok) del.mutate(r.id);
  };

  return (
    <div>
      <SecurityHeader
        tab="rules"
        actions={
          <>
            <Button size="sm" variant="ghost" icon={<Download />} loading={exporting} onClick={() => void download(filtered.length !== counts.all ? filtered.map((r) => r.id) : undefined)}>
              Export{filtered.length !== counts.all ? ` ${filtered.length}` : ''}
            </Button>
            {isAdmin && (
              <>
                <Button size="sm" variant="ghost" icon={<Upload />} onClick={() => setImporting(true)}>
                  Import
                </Button>
                <ButtonLink to="/security/rules/new" size="sm" variant="primary" icon={<Plus />}>
                  New rule
                </ButtonLink>
              </>
            )}
          </>
        }
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={(v) => setQ(v || null)} placeholder="Search rules, techniques, tags…" className="min-w-[14rem] flex-1" />
        <SegmentedControl<EnabledFilter>
          size="sm"
          value={(['all', 'enabled', 'disabled'] as const).includes(enabled as EnabledFilter) ? (enabled as EnabledFilter) : 'all'}
          onChange={(v) => setEnabled(v)}
          options={[
            { value: 'all', label: 'All', count: counts.all },
            { value: 'enabled', label: 'Enabled', count: counts.enabled },
            { value: 'disabled', label: 'Disabled', count: counts.disabled },
          ]}
        />
        <Select
          inputSize="sm"
          className="w-40"
          value={type}
          onChange={(e) => setType(e.target.value || null)}
          placeholder="All rule types"
          options={SIEM_RULE_TYPES.map((t) => ({ value: t, label: SIEM_RULE_TYPE_META[t].label }))}
          aria-label="Rule type"
        />
        <Select
          inputSize="sm"
          className="w-44"
          value={pack}
          onChange={(e) => setPack(e.target.value || null)}
          placeholder="All sources"
          options={[...SIEM_PACKS.map((p) => ({ value: p.id, label: p.name })), { value: 'custom', label: 'Custom rules' }]}
          aria-label="Content pack"
        />
        <Select
          inputSize="sm"
          className="w-36"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
          options={[
            { value: 'signals', label: 'Most signals' },
            { value: 'severity', label: 'Severity' },
            { value: 'name', label: 'Name' },
            { value: 'updated', label: 'Recently changed' },
          ]}
          aria-label="Sort rules"
        />
      </div>

      {(technique || tactic) && (
        <div className="mb-3 flex items-center gap-2 text-xs text-zinc-500">
          Rules mapped to
          <MitreTag technique={technique || null} tactic={tactic || null} />
          {technique && tactic && <span>in {tacticName(tactic)}</span>}
          <button type="button" onClick={clearMitre} className="cursor-pointer rounded p-0.5 hover:bg-zinc-800 hover:text-zinc-200" aria-label="Clear ATT&CK filter">
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {rules.error && !rules.data ? (
        <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
      ) : !rules.data ? (
        <LoadingState />
      ) : filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon={<ShieldCheck />}
            title={counts.all ? 'No rules match' : 'No detection rules'}
            description={counts.all ? 'Try other filters.' : 'Out-of-the-box rules appear here once the SIEM starts.'}
            action={
              isAdmin && technique ? (
                <ButtonLink to={`/security/rules/new?technique=${encodeURIComponent(technique)}${tactic ? `&tactic=${encodeURIComponent(tactic)}` : ''}`} size="sm" icon={<Plus />}>
                  Write a rule for {technique}
                </ButtonLink>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <Table className="[&>table]:min-w-[61rem]">
          <THead>
            <TH className="w-14">On</TH>
            <TH>Rule</TH>
            <TH className="w-36">Type</TH>
            <TH className="w-24">Severity</TH>
            <TH className="w-56">MITRE ATT&CK</TH>
            <TH className="w-24 text-right">Signals 7d</TH>
            <TH className="w-28 text-right">Last run</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {filtered.map((r) => (
              <TR key={r.id} onClick={() => navigate(rulePath(r.id))} className={clsx(!r.enabled && 'opacity-60 hover:opacity-100')}>
                <TD onClick={(e) => e.stopPropagation()}>
                  <Toggle size="sm" checked={r.enabled} disabled={!isAdmin || enable.isPending} onChange={(v) => enable.mutate({ id: r.id, enabled: v })} />
                </TD>
                <TD className="max-w-0">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Link to={rulePath(r.id)} onClick={(e) => e.stopPropagation()} className="truncate text-[13px] font-medium text-zinc-100 hover:text-zinc-50" title={r.name}>
                      {r.name}
                    </Link>
                    {r.builtin ? (
                      <Badge tone={r.modified ? 'amber' : 'neutral'} title={r.modified ? 'Out-of-the-box rule you changed' : 'Out-of-the-box rule'}>
                        {r.modified ? 'Modified' : 'Default'}
                      </Badge>
                    ) : (
                      <Badge tone="accent">Custom</Badge>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-zinc-500" title={r.description}>
                    {r.pack ? <span className="text-zinc-400">{PACK_NAMES[r.pack] ?? r.pack} · </span> : null}
                    {r.description || 'No description'}
                  </div>
                </TD>
                <TD>
                  <RuleTypeBadge type={r.type} />
                </TD>
                <TD>
                  <SeverityBadge severity={r.severity} />
                </TD>
                <TD className="max-w-0">{r.technique || r.tactic ? <MitreTag technique={r.technique} tactic={r.tactic} /> : <span className="text-xs text-zinc-600">—</span>}</TD>
                <TD className="text-right">
                  {r.stats && r.stats.signals7d > 0 ? (
                    <Link
                      to={`/security/signals?rule=${encodeURIComponent(r.id)}&t=7d`}
                      onClick={(e) => e.stopPropagation()}
                      className="tabular text-[13px] text-zinc-200 hover:text-zinc-50"
                      title={`${r.stats.signals24h} in the last 24 hours`}
                    >
                      {formatCompact(r.stats.signals7d)}
                      {r.stats.open > 0 && <span className="ml-1 text-[11px] text-rose-300">{r.stats.open} open</span>}
                    </Link>
                  ) : (
                    <span className="text-xs text-zinc-600">0</span>
                  )}
                </TD>
                <TD className="text-right">
                  {r.lastError ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-rose-300" title={r.lastError}>
                      <AlertTriangle className="size-3" /> Failing
                    </span>
                  ) : r.lastRunAt ? (
                    <span className="text-[11px] text-zinc-500" title={`Took ${formatDurationMs(r.lastDurationMs)}`}>
                      <RelativeTime value={r.lastRunAt} />
                    </span>
                  ) : (
                    <span className="text-[11px] text-zinc-600">{r.enabled ? 'Pending' : '—'}</span>
                  )}
                </TD>
                <TD onClick={(e) => e.stopPropagation()}>
                  <Menu
                    width="w-48"
                    trigger={({ toggle }) => (
                      <button type="button" onClick={toggle} aria-label={`Actions for ${r.name}`} className="flex size-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                        <MoreHorizontal className="size-4" />
                      </button>
                    )}
                    items={[
                      { label: isAdmin ? 'Edit' : 'View', icon: <Pencil />, onClick: () => navigate(rulePath(r.id)) },
                      ...(isAdmin
                        ? [
                            { label: 'Clone', icon: <Copy />, onClick: () => clone.mutate(r.id) },
                            { label: 'Run now', icon: <Play />, hint: 'Last hour', disabled: !r.enabled, onClick: () => run.mutate({ id: r.id }) },
                          ]
                        : []),
                      { label: 'Export JSON', icon: <Download />, onClick: () => void download([r.id]) },
                      ...(isAdmin
                        ? [
                            'divider' as const,
                            r.builtin
                              ? { label: 'Restore default', icon: <RotateCcw />, disabled: !r.modified, onClick: () => restore.mutate(r.id) }
                              : { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove(r) },
                          ]
                        : []),
                    ]}
                  />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      {rules.data && filtered.length > 0 && (
        <div className="mt-2 text-xs text-zinc-500">
          {filtered.length} of {pluralize(counts.all, 'rule')} · {counts.enabled} enabled. Rules run every 30 seconds.
        </div>
      )}

      <ImportModal open={importing} onClose={() => setImporting(false)} />
    </div>
  );
}

function ImportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<RuleImportResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const importRules = useImportRules((r) => {
    setResult(r);
    if (!r.errors.length) close();
  });
  const close = () => {
    setText('');
    setResult(null);
    setParseError(null);
    onClose();
  };
  const submit = () => {
    setResult(null);
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      setParseError(`Not valid JSON: ${(err as Error).message}`);
      return;
    }
    setParseError(null);
    importRules.mutate(doc);
  };
  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      title="Import detection rules"
      description="Paste or choose a file exported from Opsvorn (opsvorn.siem.rules). Imported rules are created as new custom rules."
      icon={<Upload />}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {result ? 'Close' : 'Cancel'}
          </Button>
          <Button variant="primary" icon={<Upload />} loading={importRules.isPending} disabled={!text.trim()} onClick={submit}>
            Import
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <input
          type="file"
          accept="application/json,.json"
          className="text-xs text-zinc-400 file:mr-3 file:cursor-pointer file:rounded-md file:border file:border-zinc-700 file:bg-zinc-800 file:px-2.5 file:py-1 file:text-xs file:text-zinc-200"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (f) setText(await f.text());
          }}
        />
        <Textarea mono rows={12} value={text} onChange={(e) => setText(e.target.value)} placeholder='{ "format": "opsvorn.siem.rules", "version": 1, "rules": [ … ] }' aria-label="Rules JSON" />
        {parseError && <p className="text-xs text-rose-300">{parseError}</p>}
        {result && result.errors.length > 0 && (
          <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-3 text-xs">
            <div className="mb-1.5 font-medium text-rose-200">
              {result.created.length} imported, {result.errors.length} failed
            </div>
            <ul className="flex flex-col gap-1 text-zinc-300">
              {result.errors.map((e) => (
                <li key={e.index}>
                  <span className="text-zinc-500">#{e.index + 1}</span> {e.name || 'Unnamed'}: {e.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
