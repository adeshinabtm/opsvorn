import { TOTP_ALGORITHMS, VARIABLE_NAME_RE, type SyntheticVariable, type TotpAlgorithm, type VariableKind } from '@shared/synthetics';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Braces, Clock3, Eye, KeyRound, Lock, Pencil, Plus, RefreshCw, ShieldCheck, Trash2, TriangleAlert, Type, Workflow } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CopyButton, EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { syntheticsApi, useSyntheticsOverview, useSyntheticTest, useVariables, type VariableInput } from './api';
import { SyntheticsNav } from './common';

const KIND_META: Record<VariableKind, { label: string; icon: ReactNode; tone: 'neutral' | 'violet' | 'amber' | 'sky'; help: string }> = {
  text: { label: 'Text', icon: <Type />, tone: 'neutral', help: 'A plain value such as a base URL or a test account email.' },
  secret: { label: 'Secret', icon: <Lock />, tone: 'violet', help: 'Encrypted at rest, masked in the UI, results, logs and exports.' },
  totp: { label: 'TOTP', icon: <ShieldCheck />, tone: 'amber', help: 'An authenticator seed: tests type the current one-time code to get through MFA.' },
  from_test: { label: 'From test', icon: <Workflow />, tone: 'sky', help: 'Extracted by an API test on a schedule, like a short-lived login token.' },
};

const REFRESH_OPTIONS = [
  { value: '60', label: 'Every minute' },
  { value: '300', label: 'Every 5 minutes' },
  { value: '900', label: 'Every 15 minutes' },
  { value: '1800', label: 'Every 30 minutes' },
  { value: '3600', label: 'Every hour' },
  { value: '21600', label: 'Every 6 hours' },
  { value: '86400', label: 'Every day' },
  { value: '604800', label: 'Every week' },
];

const refreshLabel = (s: number) => REFRESH_OPTIONS.find((o) => Number(o.value) === s)?.label.toLowerCase() ?? `every ${Math.round(s / 60)} min`;

export function VariableKindBadge({ v }: { v: Pick<SyntheticVariable, 'kind' | 'secure'> }) {
  const meta = KIND_META[v.kind];
  return (
    <Badge tone={meta.tone} icon={meta.icon}>
      {v.kind === 'text' && v.secure ? 'Secure text' : meta.label}
    </Badge>
  );
}

export default function SyntheticVariables() {
  useDocumentTitle('Global variables');
  const canEdit = useCan('responder');
  const variables = useVariables();
  const [editing, setEditing] = useState<SyntheticVariable | 'new' | null>(null);
  const [kind, setKind] = useState<'all' | VariableKind>('all');
  const [search, setSearch] = useState('');

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: variables.data?.length ?? 0 };
    for (const v of variables.data ?? []) c[v.kind] = (c[v.kind] ?? 0) + 1;
    return c;
  }, [variables.data]);

  return (
    <div>
      <PageHeader
        title="Global variables"
        icon={<Braces />}
        description={
          <>
            Values shared by every test. Reference them as <code className="text-zinc-300">{'{{ NAME }}'}</code> in URLs, headers, bodies, steps and assertions.
          </>
        }
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New variable
            </Button>
          )
        }
      />
      <SyntheticsNav />
      <QueryState query={variables}>
        {(list) => {
          const q = search.trim().toLowerCase();
          const rows = list.filter((v) => (kind === 'all' || v.kind === kind) && (!q || v.name.toLowerCase().includes(q) || v.description.toLowerCase().includes(q)));
          if (!list.length) {
            return (
              <Card>
                <EmptyState
                  icon={<Braces />}
                  title="No global variables yet"
                  description="Keep base URLs, test accounts, API keys, MFA seeds and tokens in one place. Secrets stay encrypted and masked; tests reference them by name."
                  action={
                    canEdit ? (
                      <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                        New variable
                      </Button>
                    ) : undefined
                  }
                />
              </Card>
            );
          }
          return (
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 px-4 py-3">
                <SearchInput value={search} onChange={setSearch} placeholder="Search variables" className="sm:w-64" />
                <SegmentedControl
                  size="sm"
                  value={kind}
                  onChange={setKind}
                  options={[
                    { value: 'all', label: 'All', count: counts.all },
                    ...(Object.keys(KIND_META) as VariableKind[]).map((k) => ({ value: k, label: KIND_META[k].label, count: counts[k] ?? 0 })),
                  ]}
                />
              </div>
              <Table>
                <THead>
                  <TH>Name</TH>
                  <TH>Kind</TH>
                  <TH>Value</TH>
                  <TH>Used by</TH>
                  <TH priority={3}>Updated</TH>
                  <TH className="w-28" />
                </THead>
                <tbody>
                  {rows.map((v) => (
                    <VariableRow key={v.id} v={v} canEdit={canEdit} onEdit={() => setEditing(v)} />
                  ))}
                  {!rows.length && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-xs text-zinc-500">
                        No variable matches.
                      </td>
                    </tr>
                  )}
                </tbody>
              </Table>
            </Card>
          );
        }}
      </QueryState>
      {editing && <VariableEditor variable={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function VariableRow({ v, canEdit, onEdit }: { v: SyntheticVariable; canEdit: boolean; onEdit: () => void }) {
  const ref = v.kind === 'totp' ? `{{ totp('${v.name}') }}` : `{{ ${v.name} }}`;
  const remove = useAction((force: boolean) => syntheticsApi.deleteVariable(v.id, force), { invalidate: [['synthetics', 'variables']], success: `${v.name} deleted` });
  const refresh = useAction(() => syntheticsApi.refreshVariable(v.id), {
    invalidate: [['synthetics', 'variables']],
    silent: true,
    onSuccess: (r) => (r.ok ? toast.success(`${v.name} refreshed`) : toast.error(`Could not refresh ${v.name}`, { description: r.error })),
  });

  return (
    <TR>
      <TD>
        <div className="flex items-center gap-1.5 max-sm:flex-wrap max-sm:gap-y-0">
          <span title={v.name} className="truncate font-mono text-[13px] font-medium text-zinc-100">
            {v.name}
          </span>
          <CopyButton text={ref} label={`Copy ${ref}`} />
        </div>
        {v.description && <div className="mt-0.5 max-w-md truncate text-xs text-zinc-500">{v.description}</div>}
      </TD>
      <TD>
        <VariableKindBadge v={v} />
      </TD>
      <TD className="max-w-sm">
        {v.kind === 'totp' ? (
          <TotpCode id={v.id} spec={v.totp} />
        ) : (
          <span className={clsx('block truncate font-mono text-xs', v.secure ? 'tracking-widest text-zinc-500' : 'text-zinc-300')} title={v.secure ? undefined : v.value}>
            {v.value || <span className="font-sans tracking-normal text-zinc-600 italic">empty</span>}
          </span>
        )}
        {v.kind === 'from_test' && v.fromTest && (
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[11px] text-zinc-500">
            <RefreshCw className="size-3" />
            <span>
              <span className="font-mono text-zinc-400">{v.fromTest.variable}</span> from{' '}
              <Link to={`/synthetics/tests/${v.fromTest.testId}`} className="text-accent-300 hover:underline">
                its test
              </Link>
              , {refreshLabel(v.fromTest.refreshSeconds)}
            </span>
            {v.lastRefreshAt && (
              <span>
                · <RelativeTime value={v.lastRefreshAt} />
              </span>
            )}
          </div>
        )}
        {v.lastError && (
          <div className="mt-1 flex items-start gap-1 text-[11px] text-rose-300">
            <TriangleAlert className="mt-px size-3 shrink-0" />
            <span className="line-clamp-2">{v.lastError}</span>
          </div>
        )}
      </TD>
      <TD>
        {v.usedBy.length ? (
          <div className="flex max-w-56 flex-wrap gap-x-1.5 text-xs" title={v.usedBy.map((u) => u.name).join('\n')}>
            {v.usedBy.slice(0, 2).map((u, i) => (
              <Link key={u.id} to={`/synthetics/tests/${u.id}`} className="truncate text-zinc-300 hover:text-accent-200">
                {u.name}
                {i < Math.min(v.usedBy.length, 2) - 1 ? ',' : ''}
              </Link>
            ))}
            {v.usedBy.length > 2 && <span className="text-zinc-500">+{v.usedBy.length - 2}</span>}
          </div>
        ) : (
          <span className="text-xs text-zinc-600">Unused</span>
        )}
      </TD>
      <TD priority={3} className="text-xs whitespace-nowrap text-zinc-500">
        <RelativeTime value={v.updatedAt} />
      </TD>
      <TD>
        {canEdit && (
          <div className="flex justify-end gap-0.5">
            {v.kind === 'from_test' && (
              <IconButton label="Refresh now" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
                <RefreshCw className={clsx(refresh.isPending && 'animate-spin')} />
              </IconButton>
            )}
            <IconButton label="Edit" onClick={onEdit}>
              <Pencil />
            </IconButton>
            <IconButton
              label="Delete"
              onClick={async () => {
                const used = v.usedBy.length;
                const ok = await confirmDialog({
                  title: `Delete ${v.name}?`,
                  message: used
                    ? `${used} test${used === 1 ? '' : 's'} use${used === 1 ? 's' : ''} it (${v.usedBy.map((u) => u.name).join(', ')}) and will fail until you update ${used === 1 ? 'it' : 'them'}.`
                    : 'No test uses it.',
                  confirmLabel: used ? 'Delete anyway' : 'Delete',
                  danger: true,
                  ...(used ? { typeToConfirm: v.name } : {}),
                });
                if (ok) remove.mutate(used > 0);
              }}
            >
              <Trash2 />
            </IconButton>
          </div>
        )}
      </TD>
    </TR>
  );
}

/** The current one-time code, revealed on demand and refreshed when its period rolls over. */
function TotpCode({ id, spec }: { id: string; spec: SyntheticVariable['totp'] }) {
  const [shown, setShown] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const q = useQuery({
    queryKey: ['synthetics', 'variables', id, 'totp'],
    queryFn: async () => ({ ...(await syntheticsApi.totp(id)), at: Date.now() }),
    enabled: shown,
    refetchInterval: (query) => (query.state.data ? Math.max(query.state.data.remaining * 1000 - (Date.now() - query.state.data.at), 500) : false),
    gcTime: 0,
  });
  useEffect(() => {
    if (!shown) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [shown]);

  const period = spec?.period ?? 30;
  const left = q.data ? Math.max(0, q.data.remaining - (now - q.data.at) / 1000) : 0;
  const meta = `${spec?.digits ?? 6} digits · ${period}s · ${spec?.algorithm ?? 'SHA1'}`;
  if (!shown) {
    return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-mono text-xs tracking-widest text-zinc-500">••••••••</span>
        <button type="button" onClick={() => setShown(true)} className="inline-flex cursor-pointer items-center gap-1 text-[11px] whitespace-nowrap text-accent-300 hover:text-accent-200">
          <Eye className="size-3" /> Show code
        </button>
        <span className="text-[11px] whitespace-nowrap text-zinc-600">{meta}</span>
      </div>
    );
  }
  if (q.error) return <span className="text-xs text-rose-300">{errorMessage(q.error)}</span>;
  return (
    <div className="flex items-center gap-2.5">
      <span className="font-mono text-[15px] font-semibold tracking-[0.2em] text-zinc-50 tabular">{q.data ? q.data.code.replace(/^(\d{3})(\d+)$/, '$1 $2') : '··· ···'}</span>
      {q.data && <CopyButton text={q.data.code} label="Copy code" />}
      <span className="relative size-4" title={`${Math.ceil(left)}s left`}>
        <svg viewBox="0 0 20 20" className="size-4 -rotate-90">
          <circle cx="10" cy="10" r="8" className="fill-none stroke-zinc-800" strokeWidth="3" />
          <circle
            cx="10"
            cy="10"
            r="8"
            className={clsx('fill-none transition-[stroke-dashoffset] duration-200 ease-linear', left < 6 ? 'stroke-amber-400' : 'stroke-accent-400')}
            strokeWidth="3"
            strokeDasharray={50.27}
            strokeDashoffset={50.27 * (1 - left / period)}
          />
        </svg>
      </span>
      <span className="text-[11px] text-zinc-500 tabular">{Math.ceil(left)}s</span>
      <button type="button" onClick={() => setShown(false)} className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-300">
        Hide
      </button>
    </div>
  );
}

function VariableEditor({ variable, onClose }: { variable: SyntheticVariable | null; onClose: () => void }) {
  const editing = !!variable;
  const [name, setName] = useState(variable?.name ?? '');
  const [kind, setKind] = useState<VariableKind>(variable?.kind ?? 'text');
  const [description, setDescription] = useState(variable?.description ?? '');
  // Masked values come back as dots; an untouched empty field keeps the stored value.
  const [value, setValue] = useState(variable && !variable.secure ? variable.value : '');
  const [secure, setSecure] = useState(variable?.secure ?? false);
  const [digits, setDigits] = useState(variable?.totp?.digits ?? 6);
  const [period, setPeriod] = useState(variable?.totp?.period ?? 30);
  const [algorithm, setAlgorithm] = useState<TotpAlgorithm>(variable?.totp?.algorithm ?? 'SHA1');
  const [testId, setTestId] = useState(variable?.fromTest?.testId ?? '');
  const [extracted, setExtracted] = useState(variable?.fromTest?.variable ?? '');
  const [refreshSeconds, setRefreshSeconds] = useState(variable?.fromTest?.refreshSeconds ?? 3600);
  const [error, setError] = useState<string | null>(null);

  const overview = useSyntheticsOverview();
  const apiTests = (overview.data?.tests ?? []).filter((t) => t.type === 'api');
  const source = useSyntheticTest(kind === 'from_test' && testId ? testId : undefined, '24h');
  const extractions = useMemo(() => {
    const steps = (source.data?.test.config as { steps?: Array<{ name?: string; extract?: Array<{ name: string }> }> } | undefined)?.steps ?? [];
    return steps.flatMap((s, i) => (s.extract ?? []).map((e) => ({ value: e.name, label: e.name, step: s.name || `Step ${i + 1}` })));
  }, [source.data]);

  const nameOk = VARIABLE_NAME_RE.test(name);
  const hadSecret = !!variable?.secure;
  const needsValue = (kind === 'secret' || kind === 'totp') && !hadSecret;
  const valid = nameOk && (!needsValue || value.trim()) && (kind !== 'from_test' || (testId && extracted.trim()));
  const ref = kind === 'totp' ? `{{ totp('${name || 'NAME'}') }}` : `{{ ${name || 'NAME'} }}`;

  const save = useAction(
    (force: boolean) => {
      const body: VariableInput = { name, kind, description: description.trim() };
      if (kind === 'text' || kind === 'from_test') body.secure = secure;
      if (kind !== 'from_test' && (value !== '' || !hadSecret)) body.value = value;
      if (kind === 'totp') body.totp = { digits, period, algorithm };
      if (kind === 'from_test') body.fromTest = { testId, variable: extracted.trim(), refreshSeconds };
      return variable ? syntheticsApi.updateVariable(variable.id, body, force) : syntheticsApi.createVariable(body);
    },
    {
      invalidate: [['synthetics', 'variables']],
      success: editing ? 'Variable saved' : 'Variable created',
      silent: true,
      onSuccess: (v) => {
        if (v.kind === 'from_test' && v.lastError) toast.error(`${v.name} saved, but the first refresh failed`, { description: v.lastError });
        onClose();
      },
      onError: (err) => setError(errorMessage(err)),
    },
  );

  const submit = async () => {
    setError(null);
    if (variable && name !== variable.name && variable.usedBy.length) {
      const n = variable.usedBy.length;
      const ok = await confirmDialog({
        title: `Rename ${variable.name} to ${name}?`,
        message: `${n} test${n === 1 ? '' : 's'} reference${n === 1 ? 's' : ''} {{ ${variable.name} }} (${variable.usedBy.map((u) => u.name).join(', ')}). Update ${n === 1 ? 'it' : 'them'} after renaming or ${n === 1 ? 'it' : 'they'} will fail.`,
        confirmLabel: 'Rename',
      });
      if (!ok) return;
      save.mutate(true);
      return;
    }
    save.mutate(false);
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Braces />}
      title={editing ? `Edit ${variable.name}` : 'New variable'}
      footer={
        <>
          {error && <span className="mr-auto max-w-sm text-xs text-rose-300">{error}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={submit}>
            {editing ? 'Save variable' : 'Create variable'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {(Object.keys(KIND_META) as VariableKind[]).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKind(k)}
              className={clsx(
                'flex cursor-pointer flex-col items-start gap-1 rounded-lg border px-3 py-2 text-left transition-colors [&_svg]:size-4',
                kind === k ? 'border-accent-500/60 bg-accent-500/10 text-zinc-50' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
              )}
            >
              {KIND_META[k].icon}
              <span className="text-[13px] font-medium">{KIND_META[k].label}</span>
            </button>
          ))}
        </div>
        <p className="-mt-2 text-xs text-zinc-500">{KIND_META[kind].help}</p>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" required error={name && !nameOk ? 'Upper-case letters, digits and _, starting with a letter' : undefined} hint={!name || nameOk ? <code>{ref}</code> : undefined}>
            <Input mono value={name} onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} placeholder="API_TOKEN" autoFocus={!editing} />
          </Field>
          <Field label="Description">
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it is and who owns it" />
          </Field>
        </div>

        {kind === 'text' && (
          <>
            <Field label="Value">
              <Textarea mono rows={2} value={value} onChange={(e) => setValue(e.target.value)} placeholder={hadSecret ? 'Leave empty to keep the current value' : 'https://staging.example.com'} />
            </Field>
            <Toggle checked={secure} onChange={setSecure} label="Secure" description="Encrypt the value and mask it everywhere, like a secret." />
          </>
        )}

        {kind === 'secret' && (
          <Field label="Secret value" required={!hadSecret} hint="Encrypted at rest. Nobody can read it back, including admins and exports.">
            <Input mono type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={hadSecret ? 'Leave empty to keep the current secret' : 'sk_live_…'} leading={<KeyRound />} />
          </Field>
        )}

        {kind === 'totp' && (
          <>
            <Field
              label="Seed"
              required={!hadSecret}
              hint="The base32 secret shown under the QR code when you enable MFA on the test account, or the whole otpauth:// URI (which also sets digits, period and algorithm)."
            >
              <Input mono type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={hadSecret ? 'Leave empty to keep the current seed' : 'JBSWY3DPEHPK3PXP or otpauth://totp/…'} leading={<ShieldCheck />} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Digits">
                <Select value={String(digits)} onChange={(e) => setDigits(Number(e.target.value))} options={[6, 7, 8].map((d) => ({ value: String(d), label: `${d} digits` }))} />
              </Field>
              <Field label="Period">
                <Select value={String(period)} onChange={(e) => setPeriod(Number(e.target.value))} options={[15, 30, 60, 90, 120].map((p) => ({ value: String(p), label: pluralize(p, 'second') }))} />
              </Field>
              <Field label="Algorithm">
                <Select value={algorithm} onChange={(e) => setAlgorithm(e.target.value as TotpAlgorithm)} options={TOTP_ALGORITHMS.map((a) => ({ value: a, label: a }))} />
              </Field>
            </div>
            <p className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">
              In a browser test, type <code className="text-zinc-200">{`{{ totp('${name || 'NAME'}') }}`}</code> into the code field. Codes are computed when the step runs, so retries get a fresh one.
            </p>
          </>
        )}

        {kind === 'from_test' && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="API test" required hint="Opsvorn runs the whole test and keeps the value it extracts.">
                <Select
                  value={testId}
                  onChange={(e) => {
                    setTestId(e.target.value);
                    setExtracted('');
                  }}
                  placeholder={apiTests.length ? 'Choose a test' : 'No API tests yet'}
                  options={apiTests.map((t) => ({ value: t.id, label: t.name }))}
                />
              </Field>
              <Field label="Extracted variable" required hint={testId && !source.isLoading && !extractions.length ? 'This test extracts nothing yet: add an extraction to one of its steps.' : 'A value the test extracts from a response.'}>
                {extractions.length ? (
                  <Select
                    value={extracted}
                    onChange={(e) => setExtracted(e.target.value)}
                    placeholder="Choose a variable"
                    options={extractions.map((x) => ({ value: x.value, label: `${x.label}  ·  ${x.step}` }))}
                  />
                ) : (
                  <Input mono value={extracted} onChange={(e) => setExtracted(e.target.value)} placeholder="AUTH_TOKEN" />
                )}
              </Field>
            </div>
            <Field label="Refresh" hint="Tests always read the latest value; failures keep the previous one and show the error here.">
              <Select value={String(refreshSeconds)} onChange={(e) => setRefreshSeconds(Number(e.target.value))} options={REFRESH_OPTIONS} className="max-w-60" />
            </Field>
            <Toggle checked={secure} onChange={setSecure} label="Secure" description="Encrypt the extracted value and mask it, for tokens and session cookies." />
            {editing && variable.kind === 'from_test' && (
              <p className="flex items-center gap-1.5 text-xs text-zinc-500">
                <Clock3 className="size-3.5" />
                {variable.lastRefreshAt ? (
                  <>
                    Last refreshed <RelativeTime value={variable.lastRefreshAt} />
                  </>
                ) : (
                  'Not refreshed yet'
                )}
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
