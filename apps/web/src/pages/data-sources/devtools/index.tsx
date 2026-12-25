import { defaultIntegrationConfig, type DevtoolsIntegration, type DevtoolsIntegrationCreated, type DevtoolsProviderInfo } from '@shared/devtools';
import clsx from 'clsx';
import { ChevronRight, Info, Plus, Rocket, ShieldCheck, TriangleAlert, Webhook, Workflow } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, Route, Routes, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { Field, Input } from '../../../components/form';
import { Badge, ButtonLink, Card } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { formatDateTime, formatNumber, pluralize, relativeTime } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { useCreateIntegration, useDevtoolsFacets, useDevtoolsProviders, useIntegrations } from '../../delivery/api';
import { BackLink, ProviderHeader, useProviderInfo } from './layout';
import NotFound from '../../NotFound';
import { StepNumber } from '../parts';
import IntegrationPage from './Integration';
import { CATEGORIES, HealthBadge, integrationHealth, integrationPath, ProviderIcon, RECORD_LABELS } from './meta';
import { ConfigEditor, DeliveryWatcher, SetupGuide, TestPanel } from './Setup';

/** Routes under /data-sources/devtools. Owned by the devtools area. */
export default function DevtoolsSection() {
  return (
    <Routes>
      <Route index element={<ProviderGrid />} />
      <Route path=":provider" element={<ProviderPage />} />
      <Route path=":provider/connect" element={<ConnectPage />} />
      <Route path=":provider/:id" element={<IntegrationPage />} />
    </Routes>
  );
}

function ProviderGrid() {
  useDocumentTitle('Dev tools · Data sources');
  const providers = useDevtoolsProviders();
  const integrations = useIntegrations();
  const byProvider = useMemo(() => {
    const m = new Map<string, DevtoolsIntegration[]>();
    for (const i of integrations.data ?? []) m.set(i.provider, [...(m.get(i.provider) ?? []), i]);
    return m;
  }, [integrations.data]);
  if (providers.isLoading) return <LoadingState />;
  if (providers.error) return <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />;
  const all = integrations.data ?? [];
  const receiving = all.filter((i) => integrationHealth(i) === 'active').length;
  const failing = all.filter((i) => ['failing', 'errors'].includes(integrationHealth(i))).length;
  return (
    <div className="flex flex-col gap-6" data-testid="devtools-grid">
      <div className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] leading-relaxed text-zinc-300">
            Connect source control, CI/CD and feature-flag tools with signed webhooks. Deployments and DORA metrics land in{' '}
            <Link to="/delivery" className="text-accent-300 hover:underline">
              Delivery
            </Link>
            , pipelines and tests in{' '}
            <Link to="/ci" className="text-accent-300 hover:underline">
              CI Visibility
            </Link>
            , and every change on the events timeline next to your alerts.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Badge tone={all.length ? 'accent' : 'neutral'}>{pluralize(all.length, 'connection')}</Badge>
          {receiving > 0 && <Badge tone="emerald">{receiving} receiving</Badge>}
          {failing > 0 && (
            <Badge tone="rose" icon={<TriangleAlert />}>
              {failing} with errors
            </Badge>
          )}
        </div>
      </div>
      {CATEGORIES.map((c) => (
        <section key={c.id}>
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-zinc-100">{c.title}</h2>
            <p className="mt-0.5 text-xs text-zinc-500">{c.description}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {(providers.data ?? [])
              .filter((p) => p.category === c.id)
              .map((p) => (
                <ProviderCard key={p.id} info={p} integrations={byProvider.get(p.id) ?? []} />
              ))}
          </div>
        </section>
      ))}
      <section>
        <div className="mb-3">
          <h2 className="text-sm font-semibold text-zinc-100">From your pipelines</h2>
          <p className="mt-0.5 text-xs text-zinc-500">No webhook needed: post from a CI step with an ingest key.</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <OtherWay
            to="/data-sources?source=github-actions"
            icon={<Workflow />}
            title="GitHub Actions"
            text="Report deployments and upload JUnit test results from your workflows with the Opsvorn composite action."
          />
          <OtherWay
            to="/data-sources?source=deployments-api"
            icon={<Rocket />}
            title="Deployments and CI API"
            text="POST deployments, pipeline runs and JUnit XML reports from any deploy script or CI system."
          />
          <OtherWay to="/data-sources?source=datadog-ci" icon={<Webhook />} title="datadog-ci" text="Send DORA deployments and failures and custom CI pipelines from datadog-ci or Datadog API calls, with an Opsvorn ingest key." />
        </div>
      </section>
    </div>
  );
}

function OtherWay({ to, icon, title, text }: { to: string; icon: ReactNode; title: string; text: string }) {
  return (
    <Link to={to} className="group block focus-visible:outline-none">
      <Card className="flex h-full items-start gap-3 p-4 transition-colors group-hover:border-zinc-700 group-focus-visible:border-accent-500/60">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-300 [&_svg]:size-4">{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
            <ChevronRight className="ml-auto size-4 shrink-0 text-zinc-600 transition-colors group-hover:text-zinc-300" />
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{text}</p>
        </div>
      </Card>
    </Link>
  );
}

function lastDelivery(list: DevtoolsIntegration[]): string | null {
  return list.reduce<string | null>((max, i) => (i.lastReceivedAt && (!max || i.lastReceivedAt > max) ? i.lastReceivedAt : max), null);
}

function ProviderCard({ info, integrations }: { info: DevtoolsProviderInfo; integrations: DevtoolsIntegration[] }) {
  const last = lastDelivery(integrations);
  const errors = integrations.filter((i) => ['failing', 'errors'].includes(integrationHealth(i)));
  const body = (
    <Card
      className={clsx(
        'flex h-full flex-col gap-3 p-4 transition-colors',
        info.available ? 'group-hover:border-zinc-700 group-focus-visible:border-accent-500/60' : 'opacity-60',
        errors.length > 0 && 'border-rose-500/30',
      )}
    >
      <div className="flex items-start gap-3">
        <ProviderIcon provider={info.id} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[13px] font-semibold text-zinc-100">{info.label}</h3>
            {info.available && <ChevronRight className="ml-auto size-4 shrink-0 text-zinc-600 transition-colors group-hover:text-zinc-300" />}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{info.tagline}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-1">
        {info.produces.map((k) => (
          <span key={k} className="rounded border border-zinc-800 px-1.5 py-px text-[10.5px] text-zinc-400">
            {RECORD_LABELS[k]}
          </span>
        ))}
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1 text-xs">
        {!info.available ? (
          <Badge tone="neutral">Coming soon</Badge>
        ) : integrations.length === 0 ? (
          <Badge tone="neutral">Not connected</Badge>
        ) : (
          <>
            <Badge tone="accent">{integrations.length === 1 ? 'Connected' : `${integrations.length} connections`}</Badge>
            {errors.length > 0 && (
              <Badge tone="rose" icon={<TriangleAlert />} title={errors[0]!.lastError ?? undefined}>
                {errors.length === 1 && integrations.length === 1 ? 'Errors' : `${errors.length} with errors`}
              </Badge>
            )}
          </>
        )}
        {last && (
          <span className="ml-auto text-[11px] text-zinc-500" title={formatDateTime(last)}>
            Last delivery {relativeTime(last)}
          </span>
        )}
      </div>
    </Card>
  );
  if (!info.available) return <div data-testid={`devtools-card-${info.id}`}>{body}</div>;
  return (
    <Link to={info.id} className="group block focus-visible:outline-none" data-testid={`devtools-card-${info.id}`}>
      {body}
    </Link>
  );
}

function ComingSoon({ info }: { info: DevtoolsProviderInfo }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 text-[13px] text-zinc-400">
      <Info className="mt-0.5 size-4 shrink-0 text-zinc-500" />
      <div>
        The {info.label} webhook is not available in this version of Opsvorn yet. Until then, send its deployments with <code className="font-mono text-xs">POST /intake/v1/deployments</code> from a
        pipeline step (see the Deployment markers guide).
      </div>
    </div>
  );
}

function SecretBadge({ i }: { i: DevtoolsIntegration }) {
  if (i.hasSecret)
    return (
      <Badge tone="emerald" icon={<ShieldCheck />} title={i.secretSource === 'opsvorn' ? 'Secret generated by Opsvorn' : 'Secret pasted from the provider'}>
        Signed
      </Badge>
    );
  return (
    <Badge tone="slate" title="No secret: the token in the webhook URL authenticates deliveries">
      URL token
    </Badge>
  );
}

function ProviderPage() {
  const { provider } = useParams();
  const { info, isLoading, error, refetch } = useProviderInfo(provider);
  const integrations = useIntegrations();
  const isAdmin = useCan('admin');
  useDocumentTitle(info ? `${info.label} · Dev tools` : 'Dev tools');
  if (isLoading) return <LoadingState />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!info) return <NotFound />;
  const list = (integrations.data ?? []).filter((i) => i.provider === info.id);
  return (
    <div className="flex flex-col gap-5" data-testid="devtools-provider">
      <BackLink to="/data-sources/devtools">All dev tools</BackLink>
      <ProviderHeader
        info={info}
        badges={!info.available && <Badge tone="neutral">Coming soon</Badge>}
        actions={
          isAdmin &&
          info.available && (
            <ButtonLink to="connect" variant="primary" icon={<Plus />}>
              {list.length ? 'Add another' : `Connect ${info.label}`}
            </ButtonLink>
          )
        }
      />
      {!info.available && <ComingSoon info={info} />}
      {info.available && (
        <SectionCard title="Connections" description="Each connection has its own webhook URL, secret, mapping rules and delivery log." bodyClassName="p-0">
          {integrations.isLoading ? (
            <LoadingState />
          ) : list.length === 0 ? (
            <EmptyState
              compact
              icon={<Webhook />}
              title={`No ${info.label} webhooks yet`}
              description={isAdmin ? 'Connect one to get a webhook URL and the exact steps to paste it in.' : 'Ask an admin to connect one.'}
              action={
                isAdmin && (
                  <ButtonLink to="connect" variant="primary" size="sm" icon={<Plus />}>
                    Connect {info.label}
                  </ButtonLink>
                )
              }
            />
          ) : (
            <Table>
              <THead>
                <TH>Name</TH>
                <TH>Status</TH>
                <TH>Last delivery</TH>
                <TH className="text-right">Accepted</TH>
                <TH className="text-right">Ignored</TH>
                <TH className="text-right">Rejected</TH>
                <TH>Auth</TH>
              </THead>
              <tbody>
                {list.map((i) => (
                  <TR key={i.id}>
                    <TD>
                      <Link to={integrationPath(i)} className="font-medium text-zinc-100 hover:text-accent-200 hover:underline">
                        {i.name}
                      </Link>
                      <div className="mt-0.5 max-w-[28rem] truncate font-mono text-[11px] text-zinc-500">{i.webhookUrlMasked}</div>
                    </TD>
                    <TD>
                      <HealthBadge integration={i} />
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-400" title={i.lastReceivedAt ? formatDateTime(i.lastReceivedAt) : undefined}>
                      {i.lastReceivedAt ? relativeTime(i.lastReceivedAt) : '—'}
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(i.counts.accepted)}</TD>
                    <TD className="tabular text-right text-xs text-zinc-500">{formatNumber(i.counts.ignored)}</TD>
                    <TD className={clsx('tabular text-right text-xs', i.counts.rejected ? 'text-rose-300' : 'text-zinc-500')}>{formatNumber(i.counts.rejected)}</TD>
                    <TD>
                      <SecretBadge i={i} />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
      )}
      <SectionCard title={`How connecting ${info.label} works`} description="Connecting creates a webhook URL (and a secret) for these steps.">
        <SetupGuide info={info} values={null} />
      </SectionCard>
    </div>
  );
}

const STAGES = ['Configure in Opsvorn', 'Add the webhook', 'Verify'];

function Stages({ current }: { current: number }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-3 gap-y-2" aria-label="Progress">
      {STAGES.map((s, i) => (
        <li key={s} className="flex items-center gap-2">
          <StepNumber n={i + 1} done={i < current} />
          <span className={clsx('text-xs', i === current ? 'font-medium text-zinc-100' : 'text-zinc-500')}>{s}</span>
          {i < STAGES.length - 1 && <span className="mx-1 hidden h-px w-8 bg-zinc-800 sm:block" />}
        </li>
      ))}
    </ol>
  );
}

function SecretField({ info, value, onChange }: { info: DevtoolsProviderInfo; value: string; onChange: (v: string) => void }) {
  if (info.secretMode === 'generate') {
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5 text-xs leading-relaxed text-zinc-400">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
        <span>
          Opsvorn generates the {info.secretLabel.toLowerCase()} and shows it once on the next step, next to the webhook URL. Deliveries are verified with{' '}
          <code className="font-mono text-[11px] text-zinc-300">{info.signature}</code>.
        </span>
      </div>
    );
  }
  if (info.secretMode === 'none') {
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5 text-xs leading-relaxed text-zinc-400">
        <Info className="mt-0.5 size-3.5 shrink-0 text-zinc-500" />
        <span>{info.label} cannot sign deliveries, so the secret token in the webhook URL authenticates them. Treat the URL like a password.</span>
      </div>
    );
  }
  const short = value.trim().length > 0 && value.trim().length < 8;
  return (
    <Field
      label={info.secretLabel}
      error={short ? 'Secrets are at least 8 characters' : undefined}
      hint={`Optional. ${info.label} generates it when you create the webhook; paste it here (now or later in the connection's settings) and Opsvorn verifies every delivery. Without it, the secret token in the URL alone authenticates deliveries.`}
    >
      <Input type="password" mono autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} placeholder="Paste the secret" />
    </Field>
  );
}

function ConnectPage() {
  const { provider } = useParams();
  const { info, isLoading, error, refetch } = useProviderInfo(provider);
  const isAdmin = useCan('admin');
  const facets = useDevtoolsFacets().data;
  const [created, setCreated] = useState<DevtoolsIntegrationCreated | null>(null);
  const [secret, setSecret] = useState('');
  const create = useCreateIntegration(setCreated);
  useDocumentTitle(info ? `Connect ${info.label} · Dev tools` : 'Dev tools');
  if (isLoading) return <LoadingState />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!info) return <NotFound />;
  const back = <BackLink to={`/data-sources/devtools/${info.id}`}>{info.label}</BackLink>;
  if (!isAdmin || !info.available) {
    return (
      <div className="flex flex-col gap-5">
        {back}
        <EmptyState
          icon={<Webhook />}
          title={info.available ? 'Only admins can connect dev tools' : `${info.label} is coming soon`}
          description={info.available ? 'Ask an admin to connect it; you can still see deliveries once it is connected.' : undefined}
        />
      </div>
    );
  }
  const shortSecret = secret.trim().length > 0 && secret.trim().length < 8;
  return (
    <div className="flex flex-col gap-5" data-testid="devtools-connect">
      {back}
      <ProviderHeader info={info} title={`Connect ${info.label}`} />
      <Stages current={created ? 1 : 0} />
      {!created ? (
        <SectionCard title="Configure in Opsvorn" description="Name the connection and tell Opsvorn how to map what it sends. Everything here can be changed later.">
          <ConfigEditor
            info={info}
            initial={defaultIntegrationConfig()}
            services={facets?.services ?? []}
            envs={facets?.envs ?? []}
            saveLabel="Create webhook"
            requireDirty={false}
            saving={create.isPending}
            extra={<SecretField info={info} value={secret} onChange={setSecret} />}
            onSave={(d) => {
              if (shortSecret) return;
              create.mutate({ provider: info.id, name: d.name, secret: info.secretMode === 'paste' && secret.trim() ? secret.trim() : null, config: d.config });
            }}
          />
        </SectionCard>
      ) : (
        <>
          <SectionCard title={`Add the webhook in ${info.label}`} description={`Follow these steps in ${info.label}; the URL${created.secret ? ' and secret are' : ' is'} filled in for you.`}>
            <SetupGuide info={info} values={{ url: created.webhookUrl, urlMasked: false, secret: created.secret, secretSource: created.integration.secretSource }} />
          </SectionCard>
          <SectionCard
            title="Verify"
            description="Watch for the provider's first delivery, or send a signed sample through the same pipeline."
            actions={
              <ButtonLink to={integrationPath(created.integration)} variant="primary" size="sm">
                Done
              </ButtonLink>
            }
          >
            <div className="flex flex-col gap-4">
              <DeliveryWatcher integration={created.integration} />
              <TestPanel integration={created.integration} info={info} />
            </div>
          </SectionCard>
        </>
      )}
    </div>
  );
}
