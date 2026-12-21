import { useEffect, useId, useMemo, useState } from 'react';
import { Activity, Eye, FileJson, Globe2, MoreHorizontal, Network, ShieldAlert, ShieldOff, Trash2, Upload, UserRoundSearch } from 'lucide-react';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { CodeBlock, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, Select, Textarea } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { formatCompact, formatNumber, formatPct, pluralize } from '../../lib/format';
import { appsecApi, useInventory, useSpec, useSpecs, type ApiEndpoint, type ApiSpecSummary, type EndpointStatus } from './api';
import { useAppsecServiceNames } from './Findings';
import {
  AppsecNav,
  ENDPOINT_STATUS_HELP,
  ENDPOINT_STATUS_LABEL,
  EndpointStatusBadge,
  FilterChip,
  FileDrop,
  Method,
  TAG_LABEL,
  TagBadge,
  useListParam,
  useParam,
} from './util';

const MAX_SPEC_BYTES = 10 * 1024 * 1024;
const STATUSES: EndpointStatus[] = ['shadow', 'zombie', 'documented', 'orphan', 'no_spec'];
const TAGS: ApiEndpoint['tags'][number][] = ['unauthenticated', 'pii', 'public', 'under_attack', 'deprecated', 'errors'];
const endpointKey = (e: ApiEndpoint) => `${e.service} ${e.method} ${e.route}`;

export default function ApiInventory() {
  useDocumentTitle('API inventory');
  const canWrite = useCan('responder');
  const [service, setService] = useParam('service');
  const [status, setStatus] = useListParam('status');
  const [tags, setTags] = useListParam('tag');
  const [qParam, setQ] = useParam('q');
  const [selected, setSelected] = useParam('endpoint');
  const [specUpload, setSpecUpload] = useParam('spec_upload');
  const [specView, setSpecView] = useParam('spec');
  const [search, setSearch] = useState(qParam);
  const q = useDebounced(search, 300);
  useEffect(() => {
    if (q !== qParam) setQ(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const inv = useInventory({ service: service || undefined, status: status.join(',') || undefined, tag: tags.join(',') || undefined, q: qParam || undefined });
  const known = useAppsecServiceNames();
  const services = useMemo(() => [...new Set([...known, ...(inv.data?.services.map((s) => s.service) ?? []), ...(service ? [service] : [])])].sort(), [known, inv.data, service]);
  const counts = inv.data?.counts;
  const current = inv.data?.endpoints.find((e) => endpointKey(e) === selected) ?? null;

  return (
    <div>
      <PageHeader
        title="API inventory"
        icon={<Network />}
        description="Every endpoint your services serve, discovered from traces and reconciled with their OpenAPI specs: shadow (undocumented), zombie (deprecated but called) and orphan (documented but unused) APIs."
        actions={
          canWrite && (
            <Button icon={<Upload />} onClick={() => setSpecUpload('1')}>
              Upload OpenAPI spec
            </Button>
          )
        }
      />
      <AppsecNav />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Endpoints" value={formatNumber(counts?.total)} sub={`${formatNumber(inv.data?.services.length ?? 0)} services`} icon={<Network />} />
        <Stat label="Shadow APIs" value={formatNumber(counts?.shadow)} sub="Serving traffic, not in a spec" icon={<ShieldOff />} tone={counts?.shadow ? 'amber' : undefined} />
        <Stat label="Unauthenticated" value={formatNumber(counts?.unauthenticated)} sub="Called without credentials" icon={<UserRoundSearch />} tone={counts?.unauthenticated ? 'amber' : undefined} />
        <Stat label="Under attack" value={formatNumber(counts?.underAttack)} sub={`${formatNumber(counts?.pii ?? 0)} expose PII`} icon={<ShieldAlert />} tone={counts?.underAttack ? 'rose' : undefined} />
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search routes, operations…" className="sm:w-72" />
        <Select className="w-44" aria-label="Service" value={service} onChange={(e) => setService(e.target.value)} placeholder="All services" options={services.map((s) => ({ value: s, label: s }))} />
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        {STATUSES.map((s) => (
          <FilterChip key={s} active={status.includes(s)} count={counts?.[s]} onClick={() => setStatus(status.includes(s) ? status.filter((x) => x !== s) : [...status, s])}>
            <span title={ENDPOINT_STATUS_HELP[s]}>{ENDPOINT_STATUS_LABEL[s]}</span>
          </FilterChip>
        ))}
        <span className="mx-1 h-4 w-px bg-zinc-800" />
        {TAGS.map((t) => (
          <FilterChip key={t} active={tags.includes(t)} onClick={() => setTags(tags.includes(t) ? tags.filter((x) => x !== t) : [...tags, t])}>
            {TAG_LABEL[t]}
          </FilterChip>
        ))}
      </div>
      <div className="grid gap-4 2xl:grid-cols-[minmax(0,1fr)_26rem]">
        <QueryState query={inv}>
          {(data) =>
            data.endpoints.length === 0 ? (
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                <EmptyState
                  icon={<Network />}
                  title={counts?.total ? 'No endpoints match these filters' : 'No API endpoints discovered yet'}
                  description={
                    counts?.total
                      ? 'Clear a filter to see more.'
                      : 'Endpoints are discovered from server spans with http.route (or url.template). Send traces through OTLP, then upload an OpenAPI spec to classify them.'
                  }
                />
              </div>
            ) : (
              <div className="min-w-0 overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                <Table>
                  <THead>
                    <TH>Endpoint</TH>
                    <TH>Service</TH>
                    <TH>Status</TH>
                    <TH>Risk</TH>
                    <TH className="text-right">Requests 24h</TH>
                    <TH className="text-right">Errors</TH>
                    <TH>Last seen</TH>
                  </THead>
                  <tbody>
                    {data.endpoints.map((e) => (
                      <TR key={endpointKey(e)} onClick={() => setSelected(endpointKey(e))} selected={selected === endpointKey(e)}>
                        <TD className="max-w-[28rem]">
                          <div className="flex min-w-0 items-center gap-1">
                            <Method method={e.method} />
                            <span className="truncate font-mono text-xs text-zinc-100" title={e.route}>
                              {e.route}
                            </span>
                          </div>
                          {e.summary && <div className="truncate pl-[3.75rem] text-[11px] text-zinc-500">{e.summary}</div>}
                        </TD>
                        <TD className="text-xs whitespace-nowrap text-zinc-300">{e.service}</TD>
                        <TD>
                          <EndpointStatusBadge status={e.status} />
                        </TD>
                        <TD>
                          <div className="flex flex-wrap gap-1">
                            {e.tags.map((t) => (
                              <TagBadge key={t} tag={t} title={t === 'pii' ? `PII: ${e.piiKeys.join(', ')}` : t === 'under_attack' ? `${e.attacks24h} attacks in 24h` : undefined} />
                            ))}
                          </div>
                        </TD>
                        <TD className="tabular text-right text-xs text-zinc-300">{e.requests24h ? formatCompact(e.requests24h) : <span className="text-zinc-600">0</span>}</TD>
                        <TD className="tabular text-right text-xs text-zinc-400">{e.errorRate24h != null ? formatPct(e.errorRate24h * 100, 1) : '—'}</TD>
                        <TD className="text-xs text-zinc-400">{e.lastSeen ? <RelativeTime value={e.lastSeen} /> : <span className="text-zinc-600">Never</span>}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            )
          }
        </QueryState>
        <SpecsCard canWrite={canWrite} onView={setSpecView} onUpload={() => setSpecUpload('1')} />
      </div>
      <EndpointDrawer endpoint={current} onClose={() => setSelected(null)} />
      <SpecDrawer service={specView || null} onClose={() => setSpecView(null)} />
      <SpecUploadModal key={specUpload} open={Boolean(specUpload) && canWrite} preset={specUpload === '1' ? '' : specUpload} services={services} onClose={() => setSpecUpload(null)} />
    </div>
  );
}

function EndpointDrawer({ endpoint: e, onClose }: { endpoint: ApiEndpoint | null; onClose: () => void }) {
  return (
    <Drawer
      open={Boolean(e)}
      onClose={onClose}
      size="lg"
      title={
        e && (
          <span className="flex items-center gap-1 font-mono text-[15px]">
            <Method method={e.method} />
            {e.route}
          </span>
        )
      }
      description={e ? `${e.service}${e.operationId ? ` · ${e.operationId}` : ''}` : undefined}
      footer={
        e && (
          <>
            <ButtonLink size="sm" to={`/apm/services/${encodeURIComponent(e.service)}`} icon={<Activity />}>
              Service in APM
            </ButtonLink>
            {e.attacks24h > 0 && (
              <ButtonLink size="sm" to={`/app-security/attacks?service=${encodeURIComponent(e.service)}`} icon={<ShieldAlert />}>
                Attacks
              </ButtonLink>
            )}
          </>
        )
      }
    >
      {e && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-1.5">
            <EndpointStatusBadge status={e.status} />
            {e.tags.map((t) => (
              <TagBadge key={t} tag={t} />
            ))}
          </div>
          <p className="text-[13px] text-zinc-400">{ENDPOINT_STATUS_HELP[e.status]}.</p>
          <DescriptionList
            items={[
              e.summary ? ['Summary', e.summary] : null,
              ['Requests (24h)', formatNumber(e.requests24h)],
              ['Error rate (24h)', e.errorRate24h != null ? formatPct(e.errorRate24h * 100, 2) : '—'],
              ['Authentication', e.authSeen || e.unauthSeen ? `${formatNumber(e.authSeen)} with credentials · ${formatNumber(e.unauthSeen)} without` : 'Not observed'],
              ['Attacks (24h)', e.attacks24h ? <span className="text-rose-300">{formatNumber(e.attacks24h)}</span> : '0'],
              ['PII in responses or params', e.piiKeys.length ? <span className="font-mono text-xs">{e.piiKeys.join(', ')}</span> : 'None detected'],
              ['Environments', e.envs.length ? e.envs.join(', ') : '—'],
              e.samplePath ? ['Sample path', <span className="font-mono text-xs break-all">{e.samplePath}</span>] : null,
              ['First seen', e.firstSeen ? <RelativeTime value={e.firstSeen} /> : 'Never'],
              ['Last seen', e.lastSeen ? <RelativeTime value={e.lastSeen} /> : 'Never'],
            ]}
          />
          {e.status === 'shadow' && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs leading-relaxed text-amber-200">
              This route is serving traffic but is missing from the {e.service} OpenAPI spec. Document it (and its authentication) or remove it; shadow endpoints usually skip review, rate limiting
              and gateway policies.
            </div>
          )}
          {e.status === 'zombie' && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 text-xs leading-relaxed text-rose-200">
              The spec marks this operation deprecated, yet clients still call it. Find the callers in APM, migrate them, then remove the route.
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

function SpecsCard({ canWrite, onView, onUpload }: { canWrite: boolean; onView: (service: string) => void; onUpload: () => void }) {
  const q = useSpecs();
  const remove = useAction((service: string) => appsecApi.deleteSpec(service), { invalidate: ['appsec'], success: 'Spec deleted' });
  return (
    <SectionCard
      title="OpenAPI specs"
      icon={<FileJson />}
      description="One spec per service. Upload a new version from CI to keep the classification current."
      bodyClassName="p-0"
      className="h-fit"
      actions={
        canWrite && (
          <Button size="xs" variant="ghost" icon={<Upload />} onClick={onUpload}>
            Upload
          </Button>
        )
      }
    >
      <QueryState query={q}>
        {({ specs }) =>
          specs.length === 0 ? (
            <EmptyState compact icon={<FileJson />} title="No specs yet" description="Upload an OpenAPI 3 or Swagger 2 document (JSON or YAML) to find shadow, zombie and orphan APIs." />
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {specs.map((s) => (
                <SpecRow
                  key={s.service}
                  s={s}
                  canWrite={canWrite}
                  onView={() => onView(s.service)}
                  onDelete={async () => {
                    const ok = await confirmDialog({
                      title: `Delete the ${s.service} spec?`,
                      message: 'Its endpoints become "No spec" until a new spec is uploaded.',
                      confirmLabel: 'Delete',
                      danger: true,
                    });
                    if (ok) remove.mutate(s.service);
                  }}
                />
              ))}
            </ul>
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function SpecRow({ s, canWrite, onView, onDelete }: { s: ApiSpecSummary; canWrite: boolean; onView: () => void; onDelete: () => void }) {
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <button type="button" onClick={onView} className="min-w-0 flex-1 cursor-pointer text-left">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-medium text-zinc-100">{s.service}</span>
          <Badge tone="neutral">{s.format === 'openapi-3' ? 'OpenAPI 3' : 'Swagger 2'}</Badge>
        </div>
        <div className="truncate text-[11px] text-zinc-500">
          {s.title} {s.version && `v${s.version}`} · {pluralize(s.operations, 'operation')}
          {s.deprecated ? ` · ${s.deprecated} deprecated` : ''} · updated <RelativeTime value={s.updatedAt} />
        </div>
      </button>
      <Menu
        trigger={({ toggle }) => (
          <IconButton label="Spec actions" size="sm" onClick={toggle}>
            <MoreHorizontal />
          </IconButton>
        )}
        items={[
          { label: 'View operations', icon: <Eye />, onClick: onView },
          'divider',
          { label: 'Delete', icon: <Trash2 />, danger: true, disabled: !canWrite, onClick: onDelete },
        ]}
      />
    </li>
  );
}

function SpecDrawer({ service, onClose }: { service: string | null; onClose: () => void }) {
  const q = useSpec(service);
  const [tab, setTab] = useState<'operations' | 'raw'>('operations');
  return (
    <Drawer
      open={Boolean(service)}
      onClose={onClose}
      size="lg"
      title={q.data ? `${q.data.spec.title} ${q.data.spec.version ? `v${q.data.spec.version}` : ''}` : (service ?? '')}
      description={q.data ? `${service} · ${q.data.spec.format === 'openapi-3' ? 'OpenAPI 3' : 'Swagger 2'} · base path ${q.data.spec.basePath || '/'}` : undefined}
    >
      <QueryState query={q}>
        {(data) => (
          <>
            <Tabs<'operations' | 'raw'>
              className="mb-3"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: 'operations', label: 'Operations', count: data.operations.length },
                { value: 'raw', label: 'Document' },
              ]}
            />
            {tab === 'raw' ? (
              <CodeBlock code={data.raw.length > 200_000 ? `${data.raw.slice(0, 200_000)}\n…` : data.raw} />
            ) : (
              <div className="overflow-hidden rounded-lg border border-zinc-800">
                <Table>
                  <THead>
                    <TH>Operation</TH>
                    <TH>Auth</TH>
                  </THead>
                  <tbody>
                    {data.operations.map((o) => (
                      <TR key={`${o.method} ${o.path}`}>
                        <TD>
                          <div className="flex items-center gap-1">
                            <Method method={o.method} />
                            <span className={o.deprecated ? 'font-mono text-xs text-zinc-500 line-through' : 'font-mono text-xs text-zinc-100'}>{o.path}</span>
                            {o.deprecated && <Badge tone="slate">Deprecated</Badge>}
                          </div>
                          {(o.summary || o.operationId) && <div className="pl-[3.75rem] text-[11px] text-zinc-500">{o.summary || o.operationId}</div>}
                        </TD>
                        <TD className="text-xs">{o.secured ? <span className="text-emerald-300">Required</span> : <span className="text-amber-300">None</span>}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </>
        )}
      </QueryState>
    </Drawer>
  );
}

function SpecUploadModal({ open, preset, services, onClose }: { open: boolean; preset: string; services: string[]; onClose: () => void }) {
  const listId = useId();
  const [service, setService] = useState(preset);
  const [file, setFile] = useState<File | null>(null);
  const [paste, setPaste] = useState('');
  const close = () => {
    setFile(null);
    setPaste('');
    onClose();
  };
  const upload = useAction(async () => appsecApi.putSpec(service.trim(), file ? await file.text() : paste), {
    invalidate: ['appsec'],
    success: (s) => `${s.service}: ${pluralize(s.operations, 'operation')} from ${s.title}`,
    onSuccess: close,
  });
  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<Globe2 />}
      title="Upload an OpenAPI spec"
      description="OpenAPI 3.x or Swagger 2.0, as JSON or YAML. It replaces the service's previous spec."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Upload />} disabled={!service.trim() || !(file || paste.trim())} loading={upload.isPending} onClick={() => upload.mutate()}>
            Upload
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Service" required hint="The service.name its spans report.">
          <Input value={service} onChange={(e) => setService(e.target.value)} list={listId} placeholder="checkout" autoFocus />
          <datalist id={listId}>
            {services.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </Field>
        <FileDrop
          file={file}
          accept=".json,.yaml,.yml"
          maxBytes={MAX_SPEC_BYTES}
          hint="openapi.json, openapi.yaml, swagger.json"
          onFile={(f) => {
            setFile(f);
            setPaste('');
          }}
        />
        {!file && (
          <Field label="…or paste the document">
            <Textarea mono rows={8} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={'openapi: 3.0.3\ninfo:\n  title: Checkout API\n  version: 1.4.0\npaths:\n  /api/cart:\n    get: {}'} />
          </Field>
        )}
        <p className="text-xs text-zinc-500">
          From CI:{' '}
          <span className="font-mono text-zinc-400">
            curl -X PUT -H "Authorization: Bearer $VIGIL_API_KEY" --data-binary @openapi.yaml {location.origin}/api/v1/appsec/api/specs/{service || '<service>'}
          </span>
        </p>
      </div>
    </Modal>
  );
}
