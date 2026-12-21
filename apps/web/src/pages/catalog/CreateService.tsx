import { clsx } from 'clsx';
import { ArrowRight, BellRing, CircleCheck, Download, ExternalLink, Gauge, PackagePlus, ShieldCheck, Siren } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { entityPath, parseEntityRef, type CreateServiceResult } from '@shared/catalog';
import { SERVICE_TIERS, type ServiceTier } from '@shared/insights';
import { CodeBlock, CopyButton, PageHeader, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useChannels, useDocumentTitle, usePolicies, useSchedules, useServices, useUsers } from '../../lib/hooks';
import { useCatalogRefs, useCreateService, type CreateServiceInput, type EscalationTargetInput } from './api';
import { CatalogNav, Label } from './parts';

const TIER_LABELS: Record<ServiceTier, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const LANGUAGES = ['go', 'java', 'javascript', 'typescript', 'python', 'ruby', 'rust', 'dotnet', 'php', 'kotlin', 'scala', 'elixir'];
const NAME_RE = /^[^\s/][^\n\r]{0,199}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;

type OncallMode = 'none' | 'existing' | 'new';

/** Create a service: catalog definition, on-call wiring and starter monitors in one step. */
export default function CreateServicePage() {
  const [n, setN] = useState(0);
  return <CreateService key={n} onAnother={() => setN((x) => x + 1)} />;
}

function CreateService({ onAnother }: { onAnother: () => void }) {
  useDocumentTitle('Create a service');
  const fid = useId();
  const [params] = useSearchParams();
  const canCreate = useCan('responder');
  const isAdmin = useCan('admin');
  const refs = useCatalogRefs();
  const services = useServices();
  const [result, setResult] = useState<CreateServiceResult | null>(null);
  const create = useCreateService(setResult);

  const [name, setName] = useState(() => params.get('name') ?? '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [owner, setOwner] = useState(() => params.get('owner') ?? '');
  const [tier, setTier] = useState<ServiceTier | ''>('');
  const [lifecycle, setLifecycle] = useState('production');
  const [system, setSystem] = useState('');
  const [language, setLanguage] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [runbookUrl, setRunbookUrl] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [docsUrl, setDocsUrl] = useState('');
  const [chatChannel, setChatChannel] = useState('');
  const [mode, setMode] = useState<OncallMode>(() => (params.get('oncall') ? 'existing' : 'none'));
  const [serviceId, setServiceId] = useState(() => params.get('oncall') ?? '');
  const [escalate, setEscalate] = useState<'policy' | 'targets'>('targets');
  const [policyId, setPolicyId] = useState('');
  const [targets, setTargets] = useState<string[]>([]);
  const [latencyOn, setLatencyOn] = useState(true);
  const [latency, setLatency] = useState('800');
  const [errorsOn, setErrorsOn] = useState(true);
  const [errorPct, setErrorPct] = useState('5');

  const teams = useMemo(() => (refs.data ?? []).filter((r) => r.kind === 'team').map((r) => r.name), [refs.data]);
  const systems = useMemo(() => (refs.data ?? []).filter((r) => r.kind === 'system').map((r) => r.name), [refs.data]);
  const existing = useMemo(() => (refs.data ?? []).find((r) => r.kind === 'service' && r.name === name.trim()), [refs.data, name]);

  useEffect(() => {
    if (mode === 'existing' && !serviceId && services.data?.length) setServiceId(services.data[0].id);
  }, [mode, serviceId, services.data]);

  const trimmed = name.trim();
  const nameError = trimmed && !NAME_RE.test(name) ? 'Names cannot start with a space or slash.' : undefined;
  const latencyMs = latencyOn ? Number(latency) : null;
  const errorsVal = errorsOn ? Number(errorPct) : null;
  const latencyBad = latencyOn && !(Number.isFinite(latencyMs) && latencyMs! > 0 && latencyMs! <= 3_600_000);
  const errorsBad = errorsOn && !(Number.isFinite(errorsVal) && errorsVal! > 0 && errorsVal! <= 100);
  const oncallBad = (mode === 'existing' && !serviceId) || (mode === 'new' && (!isAdmin || (escalate === 'policy' && !policyId)));
  const valid = canCreate && !!trimmed && !nameError && !latencyBad && !errorsBad && !oncallBad;

  const submit = () => {
    if (!valid) return;
    const tgt: EscalationTargetInput[] = targets.map((t) => {
      const [type, ...rest] = t.split(':');
      return { type: type as EscalationTargetInput['type'], id: rest.join(':') };
    });
    const body: CreateServiceInput = {
      name: trimmed,
      title: title.trim() || null,
      description: description.trim(),
      owner: owner.trim() || null,
      tier: tier || null,
      lifecycle: lifecycle.trim() || null,
      system: system.trim() || null,
      language: language.trim() || null,
      runbookUrl: runbookUrl.trim() || null,
      repoUrl: repoUrl.trim() || null,
      docsUrl: docsUrl.trim() || null,
      chatChannel: chatChannel.trim() || null,
      tags,
      oncall:
        mode === 'existing'
          ? { mode, serviceId }
          : mode === 'new'
            ? escalate === 'policy'
              ? { mode, policyId }
              : { mode, targets: tgt }
            : { mode: 'none' },
      monitors: { latencyP95Ms: latencyOn ? latencyMs : null, errorRatePct: errorsOn ? errorsVal : null },
    };
    create.mutate(body);
  };

  if (result) return <CreatedPanel result={result} onAnother={onAnother} />;

  return (
    <>
      <PageHeader
        icon={<PackagePlus />}
        title="Create a service"
        back={{ to: '/catalog', label: 'Catalog' }}
        description="Define a service, wire it to on-call and add starter monitors in one step. You get a catalog-info.yaml to commit next to the code."
      />
      <CatalogNav />
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Service">
            <div className="flex flex-col gap-4">
              <FormGrid>
                <Field
                  label="Name"
                  required
                  htmlFor={`${fid}-name`}
                  error={nameError}
                  hint={
                    existing ? (
                      <span className="text-amber-300">
                        <Link to={entityPath('service', existing.name)} className="underline">
                          service:{existing.name}
                        </Link>{' '}
                        is already in the catalog. If it was only discovered from telemetry, this adds its definition.
                      </span>
                    ) : trimmed && !SLUG_RE.test(trimmed) ? (
                      'Tip: use the service.name your traces and logs report (usually lowercase, with dashes).'
                    ) : (
                      'As it appears in traces and logs (service.name), so telemetry merges in.'
                    )
                  }
                >
                  <Input id={`${fid}-name`} value={name} onChange={(ev) => setName(ev.target.value)} placeholder="checkout" maxLength={200} autoFocus mono />
                </Field>
                <Field label="Title" htmlFor={`${fid}-title`} hint="Display name; defaults to the name.">
                  <Input id={`${fid}-title`} value={title} onChange={(ev) => setTitle(ev.target.value)} placeholder="Checkout" maxLength={200} />
                </Field>
              </FormGrid>
              <Field label="Description" htmlFor={`${fid}-desc`}>
                <Textarea id={`${fid}-desc`} rows={2} value={description} onChange={(ev) => setDescription(ev.target.value)} placeholder="What it does and who relies on it" maxLength={5000} />
              </Field>
              <FormGrid cols={3}>
                <Field label="Owner" htmlFor={`${fid}-owner`} hint="The team that owns it.">
                  <Input id={`${fid}-owner`} value={owner} onChange={(ev) => setOwner(ev.target.value)} placeholder="payments" list={`${fid}-teams`} maxLength={200} />
                  <datalist id={`${fid}-teams`}>
                    {teams.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </Field>
                <Field label="Tier" htmlFor={`${fid}-tier`}>
                  <Select
                    id={`${fid}-tier`}
                    value={tier}
                    onChange={(ev) => setTier(ev.target.value as ServiceTier | '')}
                    options={[{ value: '', label: 'Not set' }, ...SERVICE_TIERS.map((t) => ({ value: t, label: TIER_LABELS[t] }))]}
                  />
                </Field>
                <Field label="Lifecycle" htmlFor={`${fid}-life`}>
                  <Input id={`${fid}-life`} value={lifecycle} onChange={(ev) => setLifecycle(ev.target.value)} list={`${fid}-lifes`} maxLength={100} />
                  <datalist id={`${fid}-lifes`}>
                    {['production', 'beta', 'experimental', 'deprecated'].map((v) => (
                      <option key={v} value={v} />
                    ))}
                  </datalist>
                </Field>
              </FormGrid>
              <FormGrid cols={3}>
                <Field label="System" htmlFor={`${fid}-system`}>
                  <Input id={`${fid}-system`} value={system} onChange={(ev) => setSystem(ev.target.value)} placeholder="storefront" list={`${fid}-systems`} maxLength={200} />
                  <datalist id={`${fid}-systems`}>
                    {systems.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </Field>
                <Field label="Language" htmlFor={`${fid}-lang`}>
                  <Input id={`${fid}-lang`} value={language} onChange={(ev) => setLanguage(ev.target.value)} placeholder="go" list={`${fid}-langs`} maxLength={50} />
                  <datalist id={`${fid}-langs`}>
                    {LANGUAGES.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </Field>
                <Field label="Tags">
                  <TagInput value={tags} onChange={setTags} placeholder="Add tag…" />
                </Field>
              </FormGrid>
            </div>
          </SectionCard>

          <SectionCard title="Links" description="Shown on the service page, in alerts and in pages.">
            <FormGrid>
              <Field label="Runbook" htmlFor={`${fid}-runbook`}>
                <Input id={`${fid}-runbook`} type="url" value={runbookUrl} onChange={(ev) => setRunbookUrl(ev.target.value)} placeholder="https://runbooks.example.com/checkout" />
              </Field>
              <Field label="Repository" htmlFor={`${fid}-repo`}>
                <Input id={`${fid}-repo`} type="url" value={repoUrl} onChange={(ev) => setRepoUrl(ev.target.value)} placeholder="https://github.com/acme/checkout" />
              </Field>
              <Field label="Docs" htmlFor={`${fid}-docs`}>
                <Input id={`${fid}-docs`} type="url" value={docsUrl} onChange={(ev) => setDocsUrl(ev.target.value)} placeholder="https://docs.example.com/checkout" />
              </Field>
              <Field label="Chat channel" htmlFor={`${fid}-chat`}>
                <Input id={`${fid}-chat`} value={chatChannel} onChange={(ev) => setChatChannel(ev.target.value)} placeholder="#checkout" maxLength={300} />
              </Field>
            </FormGrid>
          </SectionCard>

          <SectionCard title="On-call" icon={<Siren />} description="Who gets paged when its monitors fire, and when someone presses Page.">
            <div className="flex flex-col gap-4">
              <SegmentedControl<OncallMode>
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'none', label: 'Not yet' },
                  { value: 'existing', label: 'Existing on-call service' },
                  { value: 'new', label: 'New on-call service' },
                ]}
              />
              {mode === 'none' && <p className="text-xs text-zinc-500">The service shows up under Gaps until an on-call service is linked.</p>}
              {mode === 'existing' && (
                <Field label="On-call service" htmlFor={`${fid}-svc`}>
                  <Select
                    id={`${fid}-svc`}
                    value={serviceId}
                    onChange={(ev) => setServiceId(ev.target.value)}
                    options={(services.data ?? []).map((s) => ({ value: s.id, label: s.policyName ? `${s.name} · ${s.policyName}` : `${s.name} · no escalation policy` }))}
                    placeholder={services.isLoading ? 'Loading…' : 'Choose a service'}
                  />
                </Field>
              )}
              {mode === 'new' && (isAdmin ? <NewOncall fid={fid} escalate={escalate} setEscalate={setEscalate} policyId={policyId} setPolicyId={setPolicyId} targets={targets} setTargets={setTargets} name={title.trim() || trimmed} /> : <p className="text-xs text-amber-300">Creating on-call services and escalation policies needs the admin role. Pick an existing service or ask an admin.</p>)}
            </div>
          </SectionCard>

          <SectionCard title="Starter monitors" icon={<Gauge />} description={`APM monitors on the entry spans of ${trimmed || 'the service'}. They page its on-call service and appear on its health tab.`}>
            <div className="flex flex-col gap-3">
              <MonitorRow on={latencyOn} setOn={setLatencyOn} bad={latencyBad} label="p95 latency above">
                <Input aria-label="p95 latency threshold" value={latency} onChange={(ev) => setLatency(ev.target.value)} inputSize="sm" className="w-24" disabled={!latencyOn} inputMode="numeric" trailing="ms" />
              </MonitorRow>
              <MonitorRow on={errorsOn} setOn={setErrorsOn} bad={errorsBad} label="Error rate above">
                <Input aria-label="Error rate threshold" value={errorPct} onChange={(ev) => setErrorPct(ev.target.value)} inputSize="sm" className="w-24" disabled={!errorsOn} inputMode="decimal" trailing="%" />
              </MonitorRow>
              <p className="text-[11px] text-zinc-500">Warnings fire at 70% of the latency threshold and half the error-rate threshold. Both evaluate every minute over 5 minutes.</p>
            </div>
          </SectionCard>
        </div>

        <div className="flex flex-col gap-4 xl:sticky xl:top-4 xl:self-start">
          <Card className="p-4">
            <Label>Creates</Label>
            <ul className="mt-2 flex flex-col gap-2 text-[13px]">
              <Item ok>
                Catalog entity <span className="font-mono text-xs text-zinc-300">service:{trimmed || '…'}</span>
              </Item>
              <Item ok={mode !== 'none'}>
                {mode === 'none' ? 'No on-call yet' : mode === 'existing' ? `Linked to ${services.data?.find((s) => s.id === serviceId)?.name ?? 'an on-call service'}` : `On-call service "${title.trim() || trimmed || '…'}"`}
              </Item>
              {mode === 'new' && <Item ok={escalate === 'policy' ? !!policyId : targets.length > 0}>{escalate === 'policy' ? 'Escalates to an existing policy' : targets.length ? `New escalation policy paging ${targets.length} ${targets.length === 1 ? 'target' : 'targets'}` : 'No escalation policy yet'}</Item>}
              <Item ok={latencyOn || errorsOn}>
                {latencyOn && errorsOn ? 'Latency and error-rate monitors' : latencyOn ? 'Latency monitor' : errorsOn ? 'Error-rate monitor' : 'No monitors'}
              </Item>
            </ul>
            <Button variant="primary" className="mt-4 w-full" loading={create.isPending} disabled={!valid} onClick={submit}>
              Create service
            </Button>
            {!canCreate && <p className="mt-2 text-xs text-zinc-500">Creating services needs the responder role.</p>}
          </Card>
          <Card className="p-4 text-xs text-zinc-400">
            <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-200">
              <ShieldCheck className="size-4 text-emerald-300" /> Starts at Bronze or better
            </div>
            <p className="mt-1.5">An owner, on-call and a runbook cover most Bronze rules. Monitors and traces get you toward Silver and Gold on the scorecards.</p>
          </Card>
        </div>
      </div>
    </>
  );
}

function Item({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <li className={clsx('flex items-start gap-2', ok ? 'text-zinc-200' : 'text-zinc-500')}>
      <CircleCheck className={clsx('mt-0.5 size-3.5 shrink-0', ok ? 'text-emerald-400' : 'text-zinc-700')} />
      <span className="min-w-0">{children}</span>
    </li>
  );
}

function MonitorRow({ on, setOn, bad, label, children }: { on: boolean; setOn: (v: boolean) => void; bad: boolean; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Toggle checked={on} onChange={setOn} size="sm" label={<span className={clsx('w-36 text-[13px]', on ? 'text-zinc-200' : 'text-zinc-500')}>{label}</span>} />
      {children}
      {on && bad && <span className="text-xs text-rose-300">Enter a positive number</span>}
    </div>
  );
}

function NewOncall({
  fid,
  escalate,
  setEscalate,
  policyId,
  setPolicyId,
  targets,
  setTargets,
  name,
}: {
  fid: string;
  escalate: 'policy' | 'targets';
  setEscalate: (v: 'policy' | 'targets') => void;
  policyId: string;
  setPolicyId: (v: string) => void;
  targets: string[];
  setTargets: (v: string[]) => void;
  name: string;
}) {
  const policies = usePolicies();
  const users = useUsers();
  const schedules = useSchedules();
  const channels = useChannels();
  const options = useMemo(
    () => [
      ...(schedules.data ?? []).map((s) => ({ value: `schedule:${s.id}`, label: `Schedule · ${s.name}` })),
      ...(users.data ?? []).map((u) => ({ value: `user:${u.id}`, label: `${u.name} · ${u.email}` })),
      ...(channels.data ?? []).filter((c) => c.enabled).map((c) => ({ value: `channel:${c.id}`, label: `Channel · ${c.name}` })),
    ],
    [schedules.data, users.data, channels.data],
  );
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/30 p-3">
      <p className="text-xs text-zinc-400">
        Creates the on-call service <span className="text-zinc-200">{name || '…'}</span>. Choose who it escalates to:
      </p>
      <SegmentedControl
        size="sm"
        value={escalate}
        onChange={setEscalate}
        options={[
          { value: 'targets', label: 'New policy', icon: <BellRing /> },
          { value: 'policy', label: 'Existing policy', icon: <ArrowRight /> },
        ]}
      />
      {escalate === 'policy' ? (
        <Field label="Escalation policy" htmlFor={`${fid}-policy`}>
          <Select id={`${fid}-policy`} value={policyId} onChange={(ev) => setPolicyId(ev.target.value)} placeholder="Choose a policy" options={(policies.data ?? []).map((p) => ({ value: p.id, label: p.name }))} />
        </Field>
      ) : (
        <Field
          label="Page these first"
          hint={
            <>
              One step, escalating after 15 minutes; edit the policy later for more steps. Manage notification channels in{' '}
              <Link to="/channels" className="text-accent-300 hover:underline">
                Channels
              </Link>
              .
            </>
          }
        >
          <MultiSelect options={options} value={targets} onChange={setTargets} placeholder="People, schedules or channels" emptyText="No users, schedules or channels yet" />
        </Field>
      )}
    </div>
  );
}

function ResultLink({ to, icon, name, what }: { to: string; icon: ReactNode; name: string; what: string }) {
  return (
    <li>
      <Link to={to} className="group inline-flex min-w-0 items-center gap-1.5 text-zinc-100 hover:text-accent-300 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-zinc-500">
        {icon}
        <span className="truncate">{name}</span>
        <span className="shrink-0 text-xs text-zinc-500">{what}</span>
      </Link>
    </li>
  );
}

function CreatedPanel({ result, onAnother }: { result: CreateServiceResult; onAnother: () => void }) {
  const p = parseEntityRef(result.ref);
  const download = () => {
    const url = URL.createObjectURL(new Blob([result.definition], { type: 'text/yaml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'catalog-info.yaml';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <>
      <PageHeader icon={<PackagePlus />} title="Service created" back={{ to: '/catalog', label: 'Catalog' }} description={`${result.ref} is in the catalog.`} />
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <SectionCard
          title="catalog-info.yaml"
          description="Commit this next to the code. With a git source connected, the file becomes the source of truth."
          actions={
            <div className="flex gap-1.5">
              <CopyButton text={result.definition} label="Copy" />
              <Button size="sm" icon={<Download />} onClick={download}>
                Download
              </Button>
            </div>
          }
        >
          <CodeBlock code={result.definition} />
        </SectionCard>
        <div className="flex flex-col gap-4">
          <Card className="p-4">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-emerald-200">
              <CircleCheck className="size-4" /> All set
            </div>
            <ul className="mt-3 flex flex-col gap-2 text-[13px]">
              {p && (
                <li>
                  <Link to={entityPath(p.kind, p.name)} className="inline-flex items-center gap-1.5 text-zinc-100 hover:text-accent-300">
                    <ArrowRight className="size-3.5 text-zinc-500" /> Open {p.name} in the catalog
                  </Link>
                </li>
              )}
              {result.oncallServiceId && (
                <ResultLink to={`/services/${result.oncallServiceId}`} icon={<Siren />} name={result.oncallServiceName ?? 'On-call service'} what="on-call service" />
              )}
              {result.escalationPolicyId && (
                <ResultLink to={`/escalation-policies/${result.escalationPolicyId}`} icon={<BellRing />} name={result.escalationPolicyName ?? 'Escalation policy'} what="escalation policy" />
              )}
              {result.monitors.map((m) => (
                <ResultLink key={m.id} to={`/monitors/${m.id}`} icon={<Gauge />} name={m.name} what="monitor" />
              ))}
            </ul>
            <div className="mt-4 flex gap-2">
              {p && (
                <ButtonLink to={entityPath(p.kind, p.name, 'scorecard')} size="sm" variant="secondary">
                  See its scorecard
                </ButtonLink>
              )}
              <Button size="sm" variant="ghost" onClick={onAnother}>
                Create another
              </Button>
            </div>
          </Card>
          <Card className="p-4 text-xs text-zinc-400">
            <div className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-200">
              <ExternalLink className="size-3.5" /> Send telemetry
            </div>
            <p className="mt-1.5">
              Set <span className="font-mono text-zinc-300">OTEL_SERVICE_NAME={p?.name}</span> in the service so traces, logs and metrics merge into this entity.
            </p>
          </Card>
        </div>
      </div>
    </>
  );
}
