import { CODE_SEVERITIES, LANGUAGE_LABELS, type CodeLanguage, type CodeRuleInfo, type CodeSeverity } from '@shared/codesec';
import { clsx } from 'clsx';
import { CircleCheck, CirclePlus, FileCode2, KeyRound, MoreHorizontal, Pencil, Trash2, TriangleAlert, Wand2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Drawer, Menu } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCodeRules, useCreateCustomRules, useDeleteCustomRule, useSecretDetectors, useUpdateCustomRule, useUpdateRule, validateRules } from './api';
import { VALIDATION_LABELS } from './FindingDetail';
import { CODE_SEV_META, CodeSecHeader, CodeSeverityBadge, CweChips, useParam } from './util';

const KIND_LABELS: Record<CodeRuleInfo['kind'], string> = { taint: 'Taint flow', pattern: 'Pattern', secret: 'Secret' };

const TEMPLATE = `# Custom rules use JavaScript regular expressions.
# A rule needs pattern, pattern-either, pattern-regex or taint (sources and sinks).
# pattern never matches inside comments or strings; pattern-regex also matches strings.
rules:
  - id: no-internal-admin-url
    name: Hard-coded internal admin URL
    message: Internal admin endpoints should come from configuration, not code.
    severity: medium            # critical, high, medium, low or info
    languages: [typescript, javascript]
    pattern-regex: https?://admin\\.internal\\.
    pattern-not: \\bexample\\b
    paths:
      exclude: ["**/*.test.ts"]
    cwe: CWE-547
    fix: Read the URL from configuration.
  - id: shell-from-query
    name: Query parameter reaches a shell
    message: A query parameter reaches a shell command.
    severity: high
    languages: [python]
    taint:
      sources: ['request\\.args\\.get\\(']
      sinks: ['os\\.system\\(', 'subprocess\\.\\w+\\(.*shell=True']
      sanitizers: ['shlex\\.quote\\(']
    cwe: CWE-78
`;

export default function Rules() {
  useDocumentTitle('Rules · Code security');
  const [view, setView] = useParam('view', 'rules');
  const isAdmin = useCan('admin');
  const [editor, setEditor] = useState<{ rule: CodeRuleInfo | null } | null>(null);
  return (
    <>
      <CodeSecHeader
        tab="rules"
        actions={
          isAdmin && view !== 'detectors' ? (
            <Button size="sm" variant="primary" icon={<CirclePlus />} onClick={() => setEditor({ rule: null })}>
              Custom rule
            </Button>
          ) : undefined
        }
      />
      <div className="mb-4">
        <SegmentedControl
          size="sm"
          options={[
            { value: 'rules', label: 'Rules', icon: <FileCode2 /> },
            { value: 'detectors', label: 'Secret detectors', icon: <KeyRound /> },
          ]}
          value={view === 'detectors' ? 'detectors' : 'rules'}
          onChange={(v) => setView(v)}
        />
      </div>
      {view === 'detectors' ? <Detectors /> : <RulesView onEdit={(rule) => setEditor({ rule })} />}
      {editor && <RuleEditor rule={editor.rule} onClose={() => setEditor(null)} />}
    </>
  );
}

function RulesView({ onEdit }: { onEdit: (r: CodeRuleInfo) => void }) {
  const q = useCodeRules();
  const [search, setSearch] = useParam('q');
  const [kind, setKind] = useParam('kind');
  const [language, setLanguage] = useParam('language');
  const [origin, setOrigin] = useParam('origin');
  const [selected, setSelected] = useParam('rule');
  const rules = useMemo(() => q.data ?? [], [q.data]);
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return rules.filter(
      (r) =>
        (!kind || r.kind === kind) &&
        (!language || r.languages.includes(language)) &&
        (!origin || (origin === 'custom' ? !r.builtin : origin === 'disabled' ? !r.enabled : r.builtin)) &&
        (!needle || r.id.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle) || r.cwe.some((c) => c.toLowerCase().includes(needle))),
    );
  }, [rules, search, kind, language, origin]);
  const counts = useMemo(() => {
    const c = { taint: 0, pattern: 0, secret: 0, custom: 0, disabled: 0 };
    for (const r of rules) {
      c[r.kind]++;
      if (!r.builtin) c.custom++;
      if (!r.enabled) c.disabled++;
    }
    return c;
  }, [rules]);
  const current = selected ? rules.find((r) => r.id === selected) : undefined;
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      <p className="mb-3 text-[13px] text-zinc-500">
        {formatNumber(rules.length)} rules: {formatNumber(counts.taint)} taint flows, {pluralize(counts.pattern, 'pattern')} and {formatNumber(counts.secret)} secret detectors
        {counts.custom ? `, ${formatNumber(counts.custom)} custom` : ''}
        {counts.disabled ? `. ${formatNumber(counts.disabled)} disabled` : ''}.
      </p>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search rules or CWE…" className="sm:w-64" />
        <Select
          inputSize="sm"
          className="w-36"
          aria-label="Kind"
          placeholder="All kinds"
          value={kind}
          onChange={(e) => setKind(e.target.value || null)}
          options={(['taint', 'pattern', 'secret'] as const).map((k) => ({ value: k, label: KIND_LABELS[k] }))}
        />
        <Select
          inputSize="sm"
          className="w-40"
          aria-label="Language"
          placeholder="All languages"
          value={language}
          onChange={(e) => setLanguage(e.target.value || null)}
          options={(['javascript', 'typescript', 'python', 'go', 'java', 'ruby'] as const).map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
        />
        <Select
          inputSize="sm"
          className="w-36"
          aria-label="Origin"
          placeholder="All rules"
          value={origin}
          onChange={(e) => setOrigin(e.target.value || null)}
          options={[
            { value: 'builtin', label: 'Built-in' },
            { value: 'custom', label: 'Custom' },
            { value: 'disabled', label: 'Disabled' },
          ]}
        />
        <span className="ml-auto text-xs text-zinc-500">{pluralize(filtered.length, 'rule')}</span>
      </div>
      <Card className="overflow-hidden">
        {!filtered.length ? (
          <EmptyState compact title="No rules match" />
        ) : (
          <Table>
            <THead>
              <TH>Rule</TH>
              <TH className="w-36">Severity</TH>
              <TH>Languages</TH>
              <TH>CWE</TH>
              <TH>Precision</TH>
              <TH className="text-right">Open</TH>
              <TH className="w-20 text-right">Enabled</TH>
            </THead>
            <tbody>
              {filtered.map((r) => (
                <RuleRow key={r.id} r={r} onOpen={() => setSelected(r.id)} onEdit={() => onEdit(r)} />
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {current && <RuleDrawer r={current} onClose={() => setSelected(null)} onEdit={() => onEdit(current)} />}
    </>
  );
}

function languageList(langs: string[]): string {
  const shown = langs.filter((l) => l !== 'other' && !(l === 'typescript' && langs.includes('javascript')));
  if (shown.length >= 6) return 'All languages';
  return shown.map((l) => (l === 'javascript' && langs.includes('typescript') ? 'JS/TS' : (LANGUAGE_LABELS[l as CodeLanguage] ?? l))).join(', ');
}

function RuleRow({ r, onOpen, onEdit }: { r: CodeRuleInfo; onOpen: () => void; onEdit: () => void }) {
  const isAdmin = useCan('admin');
  const update = useUpdateRule();
  const del = useDeleteCustomRule();
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete ${r.name}?`,
      message: 'Open findings of this rule close on the next scan of each repository.',
      confirmLabel: 'Delete rule',
      danger: true,
    });
    if (ok) del.mutate(r.id);
  };
  return (
    <TR onClick={onOpen} className={clsx(!r.enabled && 'opacity-60')}>
      <TD className="max-w-0 min-w-72">
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={(e) => (e.stopPropagation(), onOpen())} className="truncate text-left font-medium text-zinc-100 hover:text-accent-200">
            {r.name}
          </button>
          {!r.builtin && <Badge tone="violet">Custom</Badge>}
          {r.hasAutofix && (
            <span title="Suggests a fix" className="text-accent-300">
              <Wand2 className="size-3.5" aria-label="Suggests a fix" />
            </span>
          )}
        </div>
        <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">
          {r.id} · {KIND_LABELS[r.kind]}
        </div>
      </TD>
      <TD onClick={(e) => e.stopPropagation()}>
        {isAdmin ? (
          <Select
            inputSize="sm"
            aria-label={`Severity of ${r.name}`}
            value={r.severityOverride ?? ''}
            disabled={update.isPending}
            onChange={(e) => update.mutate({ id: r.id, severityOverride: (e.target.value || null) as CodeSeverity | null })}
            className={clsx('w-40', CODE_SEV_META[r.severity].text)}
            options={[{ value: '', label: r.severityOverride ? 'Rule default' : `Default (${r.severity})` }, ...CODE_SEVERITIES.map((s) => ({ value: s, label: CODE_SEV_META[s].label }))]}
          />
        ) : (
          <CodeSeverityBadge severity={r.severity} />
        )}
      </TD>
      <TD className="text-xs whitespace-nowrap text-zinc-400">{languageList(r.languages)}</TD>
      <TD>
        <CweChips cwe={r.cwe} />
      </TD>
      <TD className="text-xs text-zinc-400 capitalize">{r.precision}</TD>
      <TD className="text-right">
        {r.openFindings ? (
          <Link to={`/code-security/findings?rule=${encodeURIComponent(r.id)}`} onClick={(e) => e.stopPropagation()} className="tabular text-zinc-200 hover:text-accent-200">
            {formatNumber(r.openFindings)}
          </Link>
        ) : (
          <span className="text-xs text-zinc-600">0</span>
        )}
      </TD>
      <TD onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-end gap-1">
          <Toggle
            size="sm"
            checked={r.enabled}
            disabled={!isAdmin || update.isPending}
            onChange={(enabled) => update.mutate({ id: r.id, enabled })}
            label={<span className="sr-only">Enable {r.name}</span>}
          />
          {isAdmin && !r.builtin && (
            <Menu
              align="right"
              trigger={({ toggle }) => (
                <button type="button" onClick={toggle} aria-label={`Actions for ${r.name}`} className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                  <MoreHorizontal className="size-4" />
                </button>
              )}
              items={[
                { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove() },
              ]}
            />
          )}
        </div>
      </TD>
    </TR>
  );
}

function RuleDrawer({ r, onClose, onEdit }: { r: CodeRuleInfo; onClose: () => void; onEdit: () => void }) {
  const isAdmin = useCan('admin');
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={r.name}
      description={<span className="font-mono">{r.id}</span>}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Link to={`/code-security/findings?rule=${encodeURIComponent(r.id)}&state=all`} className="text-xs text-zinc-400 hover:text-zinc-100">
            All findings of this rule
          </Link>
          {isAdmin && !r.builtin && (
            <Button size="sm" icon={<Pencil />} onClick={onEdit}>
              Edit rule
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-5">
        <div className="flex flex-wrap items-center gap-1.5">
          <CodeSeverityBadge severity={r.severity} />
          <Badge tone="neutral">{KIND_LABELS[r.kind]}</Badge>
          <Badge tone={r.builtin ? 'neutral' : 'violet'}>{r.builtin ? 'Built-in' : 'Custom'}</Badge>
          {!r.enabled && <Badge tone="amber">Disabled</Badge>}
          {r.hasAutofix && (
            <Badge tone="accent" icon={<Wand2 />}>
              Autofix
            </Badge>
          )}
        </div>
        <p className="text-[13px] leading-relaxed text-zinc-300">{r.message}</p>
        {r.help && r.help !== r.message && <p className="text-[13px] leading-relaxed whitespace-pre-line text-zinc-400">{r.help}</p>}
        {r.fix && (
          <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.05] px-3 py-2.5 text-[13px] text-emerald-100/90">
            <div className="mb-0.5 text-xs font-medium text-emerald-300">How to fix</div>
            {r.fix}
          </div>
        )}
        <DescriptionList
          items={[
            ['Languages', languageList(r.languages)],
            ['CWE', r.cwe.length ? <CweChips cwe={r.cwe} max={6} /> : '—'],
            r.owasp ? ['OWASP', r.owasp] : null,
            ['Precision', <span className="capitalize">{r.precision}</span>],
            ['Open findings', formatNumber(r.openFindings ?? 0)],
            r.tags.length ? ['Tags', r.tags.join(', ')] : null,
          ]}
        />
        {r.source && <CodeBlock code={r.source} label="Rule source (YAML)" />}
      </div>
    </Drawer>
  );
}

function RuleEditor({ rule, onClose }: { rule: CodeRuleInfo | null; onClose: () => void }) {
  const [source, setSource] = useState(rule?.source ?? TEMPLATE);
  const [result, setResult] = useState<{ valid: boolean; error: string | null; rules: CodeRuleInfo[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const create = useCreateCustomRules();
  const update = useUpdateCustomRule();
  const validate = async () => {
    setChecking(true);
    try {
      setResult(await validateRules(source));
    } catch (err) {
      setResult({ valid: false, error: err instanceof ApiError ? err.message : String(err), rules: [] });
    } finally {
      setChecking(false);
    }
  };
  const save = () => {
    if (rule) update.mutate({ id: rule.id, source }, { onSuccess: onClose });
    else create.mutate(source, { onSuccess: onClose });
  };
  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={rule ? `Edit ${rule.name}` : 'New custom rules'}
      description="YAML with one rule or a rules list. Patterns are JavaScript regular expressions; comments never match, and string contents only match with pattern-regex."
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void validate()} loading={checking} icon={<CircleCheck />}>
            Validate
          </Button>
          <Button variant="primary" onClick={save} loading={create.isPending || update.isPending} disabled={!source.trim()}>
            {rule ? 'Save rule' : 'Add rules'}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <Textarea
          mono
          rows={24}
          value={source}
          spellCheck={false}
          aria-label="Rule source"
          onChange={(e) => {
            setSource(e.target.value);
            setResult(null);
          }}
        />
        {result &&
          (result.valid ? (
            <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2.5 text-[13px] text-emerald-200">
              <div className="mb-1.5 flex items-center gap-1.5 font-medium">
                <CircleCheck className="size-4" />
                {pluralize(result.rules.length, 'valid rule')}
              </div>
              <ul className="space-y-1 text-xs">
                {result.rules.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2">
                    <CodeSeverityBadge severity={r.severity} />
                    <span className="font-mono text-emerald-100">{r.id}</span>
                    <span className="text-emerald-200/70">
                      {KIND_LABELS[r.kind]} · {languageList(r.languages)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-[13px] text-rose-200">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              <span className="font-mono text-xs whitespace-pre-wrap">{result.error}</span>
            </div>
          ))}
        <p className="text-xs leading-relaxed text-zinc-500">
          Fields: <code>id</code>, <code>message</code>, <code>severity</code>, <code>languages</code> (javascript, typescript, python, go, java, ruby or generic), then{' '}
          <code>pattern</code>, <code>pattern-either</code> or <code>pattern-regex</code> with optional <code>pattern-not</code> and <code>paths.include/exclude</code>, or{' '}
          <code>taint</code> with <code>sources</code>, <code>sinks</code> and <code>sanitizers</code>. Optional: <code>name</code>, <code>cwe</code>, <code>owasp</code>,{' '}
          <code>fix</code>, <code>help</code>. Patterns with nested quantifiers are rejected.
        </p>
      </div>
    </Drawer>
  );
}

function Detectors() {
  const q = useSecretDetectors();
  const [search, setSearch] = useParam('q');
  const items = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const all = q.data ?? [];
    return needle ? all.filter((d) => d.name.toLowerCase().includes(needle) || d.provider.toLowerCase().includes(needle) || d.id.includes(needle)) : all;
  }, [q.data, search]);
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      <p className="mb-3 max-w-3xl text-[13px] text-zinc-500">
        {formatNumber(q.data?.length ?? 0)} detectors. Matches are confirmed offline by checksum, decoded structure, key pairs or entropy; Opsvorn never sends a secret to its
        provider. Each detector is also a rule you can disable or re-rank under Rules.
      </p>
      <div className="mb-3">
        <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search detectors…" className="sm:w-64" />
      </div>
      <Card className="overflow-hidden">
        {!items.length ? (
          <EmptyState compact title="No detectors match" />
        ) : (
          <Table>
            <THead>
              <TH>Detector</TH>
              <TH>Provider</TH>
              <TH className="w-24">Severity</TH>
              <TH>Confirmed by</TH>
              <TH>Keywords</TH>
            </THead>
            <tbody>
              {items.map((d) => (
                <TR key={d.id}>
                  <TD>
                    <div className="font-medium text-zinc-100">{d.name}</div>
                    <div className="font-mono text-[11px] text-zinc-500">{d.id}</div>
                  </TD>
                  <TD className="text-zinc-300">{d.provider}</TD>
                  <TD>
                    <CodeSeverityBadge severity={d.severity} />
                  </TD>
                  <TD className="text-xs text-zinc-400">{VALIDATION_LABELS[d.validation]}</TD>
                  <TD className="text-[11px] text-zinc-500">
                    {d.keywords.slice(0, 4).map((k) => (
                      <code key={k} className="mr-1 rounded bg-zinc-800/70 px-1 py-px font-mono">
                        {k}
                      </code>
                    ))}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </>
  );
}
