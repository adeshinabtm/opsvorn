import { clsx } from 'clsx';
import { BellRing, ChevronDown, EllipsisVertical, Globe, KeyRound, MapPin, Pencil, Plus, Server, Terminal, Trash2, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle, useLocations, useMonitors } from '../../lib/hooks';
import type { Location, MonitorListItem } from '../../lib/types';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, PageHeader, Stat, Tabs } from '../../components/data';
import { Field, FormGrid, Input, NumberInput } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { MONITOR_TYPE_META, StatusDot } from '../../components/status';
import { Badge, Button, Card, IconButton, Spinner } from '../../components/ui';
import { useFleetRules } from '../fleet/api';
import { RuleModal, ruleCondition } from '../fleet/Rules';
import {
  composeSnippet,
  dockerSnippet,
  envFile,
  githubActionsSnippet,
  gitlabSnippet,
  kubernetesSnippet,
  nodeSnippet,
  SYSTEMD_COMMANDS,
  systemdInstall,
  systemdUnit,
  TOKEN_PLACEHOLDER,
  type RunnerSetup,
} from './install';

/** GET /locations also reports long-running tasks (load tests, RPA, synthetic test runs) per location. */
type LocationRow = Location & { tasks?: { queued: number; running: number } };

const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const RESERVED = ['local', 'push'];

function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

type InstallTab = 'docker' | 'kubernetes' | 'systemd' | 'node' | 'ci';

const INSTALL_TABS: Array<{ value: InstallTab; label: string }> = [
  { value: 'docker', label: 'Docker' },
  { value: 'kubernetes', label: 'Kubernetes' },
  { value: 'systemd', label: 'Linux (systemd)' },
  { value: 'node', label: 'Node.js' },
  { value: 'ci', label: 'CI pipeline' },
];

function Hint({ children }: { children: ReactNode }) {
  return <p className="text-xs leading-relaxed text-zinc-500">{children}</p>;
}

/** Copy-paste runner setups for a location, with the real token when it was just issued. */
function InstallGuide({ location, token }: { location: Pick<Location, 'id' | 'name'>; token?: string }) {
  const [tab, setTab] = useState<InstallTab>('docker');
  const [checks, setChecks] = useState<number | null>(10);
  const [tasks, setTasks] = useState<number | null>(2);
  const s: RunnerSetup = {
    url: window.location.origin,
    token: token ?? TOKEN_PLACEHOLDER,
    locationId: location.id,
    locationName: location.name,
    checks: Math.max(1, checks ?? 10),
    tasks: Math.min(20, Math.max(0, tasks ?? 2)),
  };

  return (
    <div className="flex flex-col gap-3">
      <FormGrid>
        <Field label="Checks at once" htmlFor="install-checks" hint="Uptime and API checks">
          <NumberInput id="install-checks" inputSize="sm" value={checks} onChange={setChecks} min={1} max={100} />
        </Field>
        <Field label="Tasks at once" htmlFor="install-tasks" hint="Load tests, RPA, test runs; 0 = none">
          <NumberInput id="install-tasks" inputSize="sm" value={tasks} onChange={setTasks} min={0} max={20} />
        </Field>
      </FormGrid>
      <Tabs tabs={INSTALL_TABS} value={tab} onChange={setTab} />
      {tab === 'docker' && (
        <>
          <CodeBlock label="Build and run" code={dockerSnippet(s)} />
          <CodeBlock label="Or compose.yaml, after the build" code={composeSnippet(s)} />
        </>
      )}
      {tab === 'kubernetes' && (
        <>
          <CodeBlock label={`kubectl apply -f opsvorn-runner-${s.locationId}.yaml`} code={kubernetesSnippet(s)} className="[&_pre]:max-h-80" />
          <Hint>
            Each pod downloads the runner when it starts. If the cluster can’t reach Microsoft’s registry, build the image from the Docker tab, push it to yours and use it
            without the init container.
          </Hint>
        </>
      )}
      {tab === 'systemd' && (
        <>
          <CodeBlock label="1. Install it (needs Node.js 20.19 or newer)" code={systemdInstall(s)} />
          <CodeBlock label="2. Settings in /etc/opsvorn/runner.env" code={envFile(s)} />
          <CodeBlock label="3. Service in /etc/systemd/system/opsvorn-runner.service" code={systemdUnit(s)} className="[&_pre]:max-h-56" />
          <CodeBlock label="4. Start it" code={SYSTEMD_COMMANDS} />
        </>
      )}
      {tab === 'node' && (
        <>
          <CodeBlock label="Download and start (needs Node.js 20.19 or newer)" code={nodeSnippet(s)} />
          <CodeBlock label="Or keep the settings in a .env file in that folder" code={envFile(s)} />
        </>
      )}
      {tab === 'ci' && (
        <>
          <Hint>
            To test a preview that only exists inside your CI network, start a runner in the job and run the tests from this location. Use a location dedicated to CI so
            scheduled monitors don’t depend on it. Store <code className="text-zinc-300">OPSVORN_RUNNER_TOKEN</code> and a responder API key,{' '}
            <code className="text-zinc-300">OPSVORN_API_KEY</code>, as CI secrets.
          </Hint>
          <CodeBlock label="GitHub Actions" code={githubActionsSnippet(s)} className="[&_pre]:max-h-72" />
          <CodeBlock label="GitLab CI" code={gitlabSnippet(s)} className="[&_pre]:max-h-72" />
        </>
      )}
      <Hint>
        Runners only make outbound HTTPS requests to Opsvorn, so they work behind NAT and firewalls. Run several with the same token for redundancy; jobs are leased so each
        check runs once.
      </Hint>
    </div>
  );
}

/** Shows a freshly issued runner token exactly once, with setup instructions. */
function TokenModal({ location, token, onClose, rotated }: { location: Pick<Location, 'id' | 'name'>; token: string; onClose: () => void; rotated?: boolean }) {
  return (
    <Modal
      open
      onClose={onClose}
      dismissable={false}
      size="xl"
      icon={<KeyRound />}
      title={rotated ? `New token for ${location.name}` : `${location.name} is ready`}
      description={rotated ? 'The previous token stopped working immediately. Update the runner with this one.' : 'Start a runner with this token to begin executing checks from this location.'}
      footer={
        <Button variant="primary" onClick={onClose}>
          I’ve saved the token
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-4 shrink-0" />
          <span>This token is shown only once. Store it somewhere safe — you can always rotate it to get a new one.</span>
        </div>
        <Field label="Runner token">
          <CopyField value={token} />
        </Field>
        <InstallGuide location={location} token={token} />
      </div>
    </Modal>
  );
}

function InstallModal({ location, onClose }: { location: Pick<Location, 'id' | 'name'>; onClose: () => void }) {
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Terminal />}
      title={`Install a runner for ${location.name}`}
      description={
        <>
          Replace <code className="text-zinc-300">{TOKEN_PLACEHOLDER}</code> with the token shown when the location was created, or rotate the token to get a new one.
        </>
      }
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <InstallGuide location={location} />
    </Modal>
  );
}

function LocationModal({ location, onClose, onCreated }: { location?: Location; onClose: () => void; onCreated: (l: Location, token: string) => void }) {
  const [name, setName] = useState(location?.name ?? '');
  const [id, setId] = useState(location?.id ?? '');
  const [idTouched, setIdTouched] = useState(Boolean(location));
  const [region, setRegion] = useState(location?.region ?? '');
  const [showErrors, setShowErrors] = useState(false);

  const errors = {
    name: name.trim() ? null : 'Name is required',
    id: location
      ? null
      : !id
        ? 'ID is required'
        : !ID_RE.test(id)
          ? 'Lowercase letters, digits and dashes (max 40)'
          : RESERVED.includes(id)
            ? `“${id}” is reserved`
            : null,
  };
  const valid = !errors.name && !errors.id;

  const create = useAction(() => api.createLocation({ id, name: name.trim(), region: region.trim() }), {
    invalidate: ['locations'],
    success: 'Location created',
    onSuccess: (r) => onCreated(r.location, r.token),
  });
  const update = useAction(() => api.updateLocation(location!.id, { name: name.trim(), region: region.trim() }), {
    invalidate: ['locations'],
    success: 'Location updated',
    onSuccess: onClose,
  });
  const submit = () => {
    setShowErrors(true);
    if (!valid) return;
    if (location) update.mutate();
    else create.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={<MapPin />}
      title={location ? `Edit ${location.name}` : 'Add a private location'}
      description={location ? undefined : 'A location is a place checks run from. You’ll get a token to start a runner there.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending || update.isPending} onClick={submit}>
            {location ? 'Save' : 'Create location'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Name" required htmlFor="loc-name" error={showErrors ? errors.name : undefined}>
          <Input
            id="loc-name"
            value={name}
            maxLength={100}
            placeholder="Frankfurt"
            onChange={(e) => {
              setName(e.target.value);
              if (!idTouched) setId(slugify(e.target.value));
            }}
          />
        </Field>
        <FormGrid cols={2}>
          <Field label="ID" required htmlFor="loc-id" error={showErrors ? errors.id : undefined} hint={location ? 'IDs cannot be changed.' : 'Used in monitor configs and exports.'}>
            <Input
              id="loc-id"
              mono
              value={id}
              disabled={Boolean(location)}
              placeholder="eu-frankfurt"
              maxLength={40}
              onChange={(e) => {
                setIdTouched(true);
                setId(e.target.value.toLowerCase());
              }}
            />
          </Field>
          <Field label="Region" htmlFor="loc-region" hint="Optional label, e.g. eu-central-1">
            <Input id="loc-region" value={region} onChange={(e) => setRegion(e.target.value)} placeholder="eu-central-1" maxLength={100} />
          </Field>
        </FormGrid>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** Monitors that run from a location: those listing it, and for the built-in one those without locations. */
function monitorsAt(loc: LocationRow, monitors: MonitorListItem[]): MonitorListItem[] {
  return monitors.filter((m) => m.type !== 'heartbeat' && (m.locations.length ? m.locations.includes(loc.id) : loc.local));
}

function monitorPath(m: MonitorListItem): string {
  return m.type === 'api' || m.type === 'browser' || m.type === 'mobile' ? `/synthetics/tests/${m.id}` : `/monitors/${m.id}`;
}

const READ_PATHS: Record<Location['reads'][number]['kind'], (id: string) => string> = {
  database: (id) => `/databases/instances/${id}`,
  device: (id) => `/network/devices/${id}`,
  path: (id) => `/network/paths/${id}`,
  warehouse: (id) => `/data-observability/warehouses/${id}`,
  certificate: (id) => `/certificates/${id}`,
};

/** Databases, devices, paths, warehouses and certificates this location connects to. */
function Reads({ reads }: { reads: Location['reads'] }) {
  const [all, setAll] = useState(false);
  const shown = all ? reads : reads.slice(0, 5);
  return (
    <p className="mt-3 text-xs leading-relaxed text-zinc-500">
      Also connects to{' '}
      {shown.map((r, i) => (
        <span key={`${r.kind}:${r.id}`}>
          {i > 0 && ', '}
          <Link to={READ_PATHS[r.kind](r.id)} className="text-zinc-300 hover:text-zinc-100 hover:underline">
            {r.name}
          </Link>
        </span>
      ))}
      {reads.length > shown.length && (
        <>
          {' '}
          <button type="button" onClick={() => setAll(true)} className="focus-ring cursor-pointer rounded text-accent-300 hover:text-accent-200">
            and {reads.length - shown.length} more
          </button>
        </>
      )}
    </p>
  );
}

function AssignedMonitors({ monitors }: { monitors: MonitorListItem[] }) {
  return (
    <ul className="mt-2 max-h-52 divide-y divide-zinc-800/60 overflow-y-auto rounded-lg border border-zinc-800/70 bg-zinc-950/40">
      {monitors.map((m) => (
        <li key={m.id}>
          <Link to={monitorPath(m)} className="focus-ring flex items-center gap-2.5 px-2.5 py-1.5 text-xs hover:bg-zinc-800/40">
            <StatusDot status={m.enabled ? m.status : 'paused'} pulse={false} />
            <span className="min-w-0 flex-1 truncate text-zinc-200">{m.name}</span>
            <span className="shrink-0 text-[11px] text-zinc-500">{MONITOR_TYPE_META[m.type]?.label ?? m.type}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function LocationCard({
  loc,
  monitors,
  isAdmin,
  onEdit,
  onToken,
  onInstall,
}: {
  loc: LocationRow;
  monitors: MonitorListItem[] | undefined;
  isAdmin: boolean;
  onEdit: () => void;
  onToken: (token: string) => void;
  onInstall: () => void;
}) {
  const hosted = useHosted();
  const [showMonitors, setShowMonitors] = useState(false);
  const rotate = useAction(() => api.rotateLocationToken(loc.id), {
    invalidate: ['locations'],
    success: 'Token rotated',
    onSuccess: (r) => onToken(r.token),
  });
  const remove = useAction(() => api.deleteLocation(loc.id), {
    invalidate: ['locations', 'monitors', 'monitor'],
    success: 'Location deleted',
  });
  const neverSeen = !loc.local && !loc.lastSeenAt;

  return (
    <Card className="flex flex-col p-4">
      <div className="flex items-start gap-3">
        <span
          className={clsx(
            'grid size-9 shrink-0 place-items-center rounded-lg ring-1 [&_svg]:size-4',
            loc.online ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/25' : 'bg-zinc-800/60 text-zinc-500 ring-zinc-700/60',
          )}
        >
          {loc.local ? <Server /> : <Globe />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium text-zinc-100">{loc.name}</span>
            <Badge tone={loc.local ? 'accent' : 'neutral'}>{loc.local ? 'Built-in' : 'Private'}</Badge>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-500">
            <span className="font-mono">{loc.id}</span>
            {loc.region && (
              <>
                <span>·</span>
                <span>{loc.region}</span>
              </>
            )}
          </div>
        </div>
        {isAdmin && !loc.local && (
          <Menu
            items={[
              { label: 'Edit', icon: <Pencil />, onClick: onEdit },
              { label: 'Install a runner', icon: <Terminal />, onClick: onInstall },
              {
                label: 'Rotate token',
                icon: <KeyRound />,
                onClick: async () => {
                  if (
                    await confirmDialog({
                      title: `Rotate the token for ${loc.name}?`,
                      message: 'Runners using the current token stop working until you restart them with the new one.',
                      confirmLabel: 'Rotate token',
                    })
                  )
                    rotate.mutate();
                },
              },
              'divider',
              {
                label: 'Delete',
                icon: <Trash2 />,
                danger: true,
                disabled: loc.reads.length > 0,
                hint: loc.reads.length ? 'In use' : undefined,
                onClick: async () => {
                  if (
                    await confirmDialog({
                      title: `Delete ${loc.name}?`,
                      message: loc.monitorCount
                        ? `${pluralize(loc.monitorCount, 'monitor')} will stop running from this location. Monitors left without a location fall back to the built-in one.`
                        : 'Runners using its token will be disconnected.',
                      confirmLabel: 'Delete location',
                      danger: true,
                      typeToConfirm: loc.monitorCount ? loc.id : undefined,
                    })
                  )
                    remove.mutate();
                },
              },
            ]}
            trigger={({ toggle }) => (
              <IconButton label="Actions" onClick={toggle}>
                <EllipsisVertical />
              </IconButton>
            )}
          />
        )}
      </div>

      <div className="mt-4 flex items-center gap-2 text-xs">
        {neverSeen ? (
          <>
            <Spinner className="size-3.5 text-zinc-500" />
            <span className="text-zinc-400">Waiting for a runner to connect…</span>
            {isAdmin && (
              <button type="button" onClick={onInstall} className="focus-ring ml-auto flex items-center gap-1 rounded text-accent-300 hover:text-accent-200">
                <Terminal className="size-3.5" />
                Install
              </button>
            )}
          </>
        ) : (
          <>
            <span className="relative flex size-2">
              {loc.online && <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />}
              <span className={clsx('relative inline-flex size-2 rounded-full', loc.online ? 'bg-emerald-400' : 'bg-rose-500')} />
            </span>
            <span className={loc.online ? 'text-emerald-300' : 'text-rose-300'}>{loc.online ? 'Online' : 'Offline'}</span>
            <span className="text-zinc-500">
              {loc.local ? (hosted ? '· run by Opsvorn' : '· runs inside the server') : loc.lastSeenAt ? `· last seen ${relativeTime(loc.lastSeenAt)}` : ''}
            </span>
          </>
        )}
      </div>

      <dl className="mt-4 grid grid-cols-3 gap-2 border-t border-zinc-800/70 pt-3">
        <div>
          <dt className="text-[11px] text-zinc-500">Monitors</dt>
          <dd className="tabular text-base font-semibold text-zinc-100">{loc.monitorCount}</dd>
        </div>
        {[
          { label: 'Checks', title: 'Scheduled checks leased by runners, and waiting for one', queued: loc.queued, running: loc.running },
          { label: 'Tasks', title: 'Load tests, RPA bots and synthetic test runs', ...(loc.tasks ?? { queued: 0, running: 0 }) },
        ].map((u) => (
          <div key={u.label} title={u.title}>
            <dt className="text-[11px] text-zinc-500">{u.label}</dt>
            <dd className="flex items-baseline gap-1.5">
              <span className="tabular text-base font-semibold text-zinc-100">{u.running}</span>
              <span className="text-[11px] text-zinc-500">running</span>
            </dd>
            <dd className={clsx('tabular text-[11px]', u.queued > 0 && !loc.online ? 'text-amber-300' : 'text-zinc-500')}>{u.queued} queued</dd>
          </div>
        ))}
      </dl>
      {loc.monitorCount > 0 && (
        <div className="mt-3">
          <button
            type="button"
            aria-expanded={showMonitors}
            onClick={() => setShowMonitors((v) => !v)}
            className="focus-ring flex items-center gap-1 rounded text-xs text-zinc-400 hover:text-zinc-200"
          >
            <ChevronDown className={clsx('size-3.5 transition-transform', !showMonitors && '-rotate-90')} />
            {showMonitors ? 'Hide' : 'Show'} {pluralize(loc.monitorCount, 'monitor')}
          </button>
          {showMonitors &&
            (monitors ? (
              <AssignedMonitors monitors={monitorsAt(loc, monitors)} />
            ) : (
              <div className="mt-2 flex items-center gap-2 text-xs text-zinc-500">
                <Spinner className="size-3.5" /> Loading monitors…
              </div>
            ))}
        </div>
      )}
      {loc.reads.length > 0 && <Reads reads={loc.reads} />}
      {loc.version && <div className="mt-2 text-[11px] text-zinc-600">Runner v{loc.version}</div>}
    </Card>
  );
}

/** A stopped runner leaves its checks without results, so somebody should hear about it. */
function RunnerSilence() {
  const canEdit = useCan('responder');
  const rules = useFleetRules();
  const [creating, setCreating] = useState(false);
  if (!rules.data) return null;
  const covering = rules.data.filter((r) => r.enabled && r.type === 'silent' && (!r.selector.kinds?.length || r.selector.kinds.includes('runner')));
  return (
    <div
      className={clsx(
        'mb-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border px-4 py-3 text-xs leading-relaxed',
        covering.length ? 'border-zinc-800 text-zinc-400' : 'border-amber-500/30 bg-amber-500/5 text-zinc-300',
      )}
    >
      <BellRing className={clsx('size-4 shrink-0', covering.length ? 'text-zinc-500' : 'text-amber-300')} />
      <p className="min-w-60 flex-1">
        {covering.length ? (
          <>
            When a runner stops, {covering.length === 1 ? 'this rule tells' : 'these rules tell'} your team:{' '}
            {covering.map((r, i) => (
              <span key={r.id}>
                {i > 0 && ', '}
                <Link to="/fleet/rules" className="text-accent-300 hover:text-accent-200">
                  {r.name}
                </Link>{' '}
                ({ruleCondition(r).toLowerCase()})
              </span>
            ))}
            .
          </>
        ) : (
          <>
            <span className="font-medium text-zinc-100">Nobody is told when a runner stops.</span> Its monitors then have no results, so an outage behind it would go unnoticed.
          </>
        )}
      </p>
      {!covering.length && canEdit && (
        <Button size="sm" onClick={() => setCreating(true)}>
          Alert when a runner stops
        </Button>
      )}
      {creating && (
        <RuleModal
          rule={null}
          preset={{ name: 'Private location stopped', type: 'silent', threshold: 5, selector: { kinds: ['runner'] } }}
          onClose={() => setCreating(false)}
        />
      )}
    </div>
  );
}

export default function Locations() {
  useDocumentTitle('Locations');
  const isAdmin = useCan('admin');
  const q = useLocations();
  const monitors = useMonitors();
  const [modal, setModal] = useState<Location | 'new' | null>(null);
  const [issued, setIssued] = useState<{ location: Pick<Location, 'id' | 'name'>; token: string; rotated?: boolean } | null>(null);
  const [install, setInstall] = useState<Location | null>(null);

  const list = (q.data ?? []) as LocationRow[];
  const online = list.filter((l) => l.online).length;
  const queued = list.reduce((n, l) => n + l.queued + (l.tasks?.queued ?? 0), 0);
  const running = list.reduce((n, l) => n + l.running + (l.tasks?.running ?? 0), 0);
  const add = isAdmin && (
    <Button variant="primary" icon={<Plus />} onClick={() => setModal('new')}>
      Add location
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Locations"
        description="Where checks run from. Private runners poll Opsvorn over outbound HTTPS, so they work inside private networks and other regions."
        actions={add}
      />
      {modal && (
        <LocationModal
          location={modal === 'new' ? undefined : modal}
          onClose={() => setModal(null)}
          onCreated={(location, token) => {
            setModal(null);
            setIssued({ location, token });
          }}
        />
      )}
      {issued && <TokenModal location={issued.location} token={issued.token} rotated={issued.rotated} onClose={() => setIssued(null)} />}
      {install && <InstallModal location={install} onClose={() => setInstall(null)} />}

      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState icon={<MapPin />} title="No locations" description="Add a private location and start a runner to check from another network or region." action={add} />
        </Card>
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Locations" value={list.length} icon={<MapPin />} />
            <Stat label="Online" value={`${online}/${list.length}`} tone={online === list.length ? 'emerald' : 'amber'} />
            <Stat label="Queued jobs" value={queued} tone={queued > 0 ? 'amber' : 'neutral'} sub="Checks and tasks waiting for a runner" />
            <Stat label="Running jobs" value={running} sub="Checks and tasks leased by runners" />
          </div>
          {list.some((l) => !l.local) && <RunnerSilence />}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {list.map((l) => (
              <LocationCard
                key={l.id}
                loc={l}
                monitors={monitors.data}
                isAdmin={isAdmin}
                onEdit={() => setModal(l)}
                onToken={(token) => setIssued({ location: l, token, rotated: true })}
                onInstall={() => setInstall(l)}
              />
            ))}
            {isAdmin && list.length < 3 && (
              <button
                type="button"
                onClick={() => setModal('new')}
                className="focus-ring flex min-h-40 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-800 text-zinc-500 transition-colors hover:border-accent-500/50 hover:text-accent-200"
              >
                <Plus className="size-5" />
                <span className="text-sm">Add a private location</span>
                <span className="max-w-56 text-center text-xs text-zinc-600">Check from another region, cloud or office network.</span>
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}
