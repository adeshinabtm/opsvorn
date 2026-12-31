// Mobile applications: the list (platform, release health in the last 24 hours, open crash issues)
// and the create / edit form shared with the setup page.
import { MOBILE_PLATFORM_LABELS, MOBILE_PLATFORMS, type MobileApp, type MobilePlatform } from '@shared/mobile';
import { clsx } from 'clsx';
import { ArrowRight, Bug, Plus, Smartphone, UsersRound } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { EmptyState, QueryState } from '../../components/data';
import { Field, FormGrid, Input, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, relativeTime, countOf } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { type MobileAppInput, mobileApi, useMobileApps } from './api';
import { crashFreeText, formatCrashFree, MobileHeader, PLATFORM_META, PlatformIcon } from './common';

const LIVE_MS = 15 * 60_000;

export default function MobileAppsPage() {
  useDocumentTitle('Mobile apps');
  const apps = useMobileApps();
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const creating = params.get('new') === '1';
  const setCreating = (open: boolean) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (open) p.set('new', '1');
        else p.delete('new');
        return p;
      },
      { replace: true },
    );
  const list = apps.data?.apps ?? [];

  return (
    <div>
      <MobileHeader
        tab="apps"
        actions={
          canWrite && list.length > 0 ? (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
              New app
            </Button>
          ) : null
        }
      />
      <QueryState query={apps}>
        {(data) =>
          data.apps.length === 0 ? (
            <Onboarding canWrite={canWrite} onCreate={() => setCreating(true)} />
          ) : (
            <>
              <Summary apps={data.apps} />
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {data.apps.map((app) => (
                  <AppCard key={app.id} app={app} />
                ))}
              </div>
            </>
          )
        }
      </QueryState>
      <AppFormModal open={creating} app={null} onClose={() => setCreating(false)} onSaved={(app) => navigate(`/mobile/${encodeURIComponent(app.id)}/setup`)} />
    </div>
  );
}

function Onboarding({ canWrite, onCreate }: { canWrite: boolean; onCreate: () => void }) {
  return (
    <Card>
      <EmptyState
        icon={<Smartphone />}
        title="Monitor your iOS, Android, React Native and Flutter apps"
        description="Start with OpenTelemetry for application traces. For mobile RUM and crash reporting, point a compatible mobile SDK at Opsvorn to get symbolicated stack traces, ANRs and app hangs, app start and frozen frames, and release health per version, with monitors that page your on-call."
        action={
          canWrite ? (
            <Button variant="primary" icon={<Plus />} onClick={onCreate}>
              Add a mobile app
            </Button>
          ) : (
            <p className="text-xs text-zinc-500">Ask a responder or admin to add a mobile app.</p>
          )
        }
      />
      <div className="grid gap-px border-t border-zinc-800/70 bg-zinc-800/40 sm:grid-cols-3">
        {[
          ['Compatible mobile SDKs', 'Change the site or custom endpoint and the client token. Sessions, views, actions, resources, errors, crashes and long tasks keep flowing.'],
          ['Readable crashes', 'Upload dSYMs, R8/ProGuard mappings, NDK and Flutter symbols or JS source maps with curl. Crashes are re-symbolicated when symbols arrive late.'],
          ['Release health that pages', 'Crash-free sessions and users per version, adoption, regressions and new issues, with monitors routed to escalation policies.'],
        ].map(([title, body]) => (
          <div key={title} className="bg-zinc-900/60 p-4">
            <h4 className="text-[13px] font-semibold text-zinc-100">{title}</h4>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">{body}</p>
          </div>
        ))}
      </div>
    </Card>
  );
}

function Summary({ apps }: { apps: MobileApp[] }) {
  const sessions = apps.reduce((s, a) => s + a.stats.sessions, 0);
  const crashes = apps.reduce((s, a) => s + a.stats.crashes, 0);
  const open = apps.reduce((s, a) => s + a.stats.openIssues, 0);
  return (
    <p className="mb-3 text-xs text-zinc-500">
      {apps.length} {apps.length === 1 ? 'app' : 'apps'} · {countOf(sessions, 'session')} and {countOf(crashes, 'crash', 'crashes')} in the last 24 hours ·{' '}
      {formatCompact(open)} open crash {open === 1 ? 'issue' : 'issues'}
    </p>
  );
}

function AppCard({ app }: { app: MobileApp }) {
  const live = app.lastEventAt !== null && Date.now() - Date.parse(app.lastEventAt) < LIVE_MS;
  return (
    <Link
      to={`/mobile/${encodeURIComponent(app.id)}`}
      className="group flex flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 shadow-sm shadow-black/20 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
    >
      <div className="flex items-start gap-3">
        <PlatformIcon platform={app.platform} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-zinc-100">{app.name}</h3>
            <ArrowRight className="size-3.5 shrink-0 text-zinc-600 opacity-0 transition-opacity group-hover:opacity-100" />
          </div>
          <p className="mt-0.5 truncate text-xs text-zinc-500">
            {MOBILE_PLATFORM_LABELS[app.platform]} · {app.service}
            {app.env ? ` · ${app.env}` : ''}
            {app.latestVersion ? ` · v${app.latestVersion}` : ''}
          </p>
        </div>
        {!app.lastEventAt ? (
          <Badge tone="amber">Waiting for data</Badge>
        ) : live ? (
          <Badge tone="emerald" title={`Last event ${relativeTime(app.lastEventAt)}`}>
            Live
          </Badge>
        ) : (
          <Badge tone="slate" title="Time of the last event">
            {relativeTime(app.lastEventAt)}
          </Badge>
        )}
      </div>
      <div className="mt-4 grid grid-cols-3 gap-3 border-t border-zinc-800/70 pt-3">
        <div>
          <div className="truncate text-[11px] text-zinc-500" title="Sessions without a crash">
            Crash-free
          </div>
          <div className={clsx('tabular mt-0.5 text-lg font-semibold', crashFreeText(app.stats.crashFreeSessions))}>{formatCrashFree(app.stats.crashFreeSessions)}</div>
        </div>
        <div>
          <div className="flex items-center gap-1 text-[11px] text-zinc-500">
            <UsersRound className="size-3" /> Sessions
          </div>
          <div className="tabular mt-0.5 text-lg font-semibold text-zinc-100">{formatCompact(app.stats.sessions)}</div>
        </div>
        <div>
          <div className="flex items-center gap-1 text-[11px] text-zinc-500">
            <Bug className="size-3" /> Open issues
          </div>
          <div className={clsx('tabular mt-0.5 text-lg font-semibold', app.stats.openIssues ? 'text-rose-300' : 'text-zinc-100')}>{formatCompact(app.stats.openIssues)}</div>
        </div>
      </div>
    </Link>
  );
}

// ------------------------------------------------------------------------------------- form

const SDK_PLATFORMS = MOBILE_PLATFORMS.filter((p) => p !== 'other');

interface FormState {
  name: string;
  platform: MobilePlatform;
  service: string;
  env: string;
  bundleId: string;
  ddApplicationIds: string;
  requireToken: boolean;
  serviceId: string;
}

function initial(app: MobileApp | null): FormState {
  return {
    name: app?.name ?? '',
    platform: app?.platform ?? 'ios',
    service: app?.service ?? '',
    env: app?.env ?? 'production',
    bundleId: app?.bundleId ?? '',
    ddApplicationIds: app?.ddApplicationIds.join(', ') ?? '',
    requireToken: app?.requireToken ?? true,
    serviceId: app?.serviceId ?? '',
  };
}

const slug = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);

/** Create or edit a mobile app. */
export function AppFormModal({ open, app, onClose, onSaved }: { open: boolean; app: MobileApp | null; onClose: () => void; onSaved: (app: MobileApp) => void }) {
  return open ? <AppForm app={app} onClose={onClose} onSaved={onSaved} /> : null;
}

function AppForm({ app, onClose, onSaved }: { app: MobileApp | null; onClose: () => void; onSaved: (app: MobileApp) => void }) {
  const [form, setForm] = useState<FormState>(() => initial(app));
  const [serviceTouched, setServiceTouched] = useState(Boolean(app));
  const services = useServices().data ?? [];
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const save = useAction(
    (input: MobileAppInput) => (app ? mobileApi.updateApp(app.id, input) : mobileApi.createApp(input)),
    {
      invalidate: [['mobile', 'apps']],
      success: app ? 'App updated' : 'App created',
      onSuccess: (saved) => {
        onClose();
        onSaved(saved);
      },
    },
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({
      name: form.name.trim(),
      platform: form.platform,
      service: form.service.trim(),
      env: form.env.trim() || undefined,
      bundleId: form.bundleId.trim() || null,
      ddApplicationIds: form.ddApplicationIds
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      requireToken: form.requireToken,
      serviceId: form.serviceId || null,
    });
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Smartphone />}
      title={app ? `Edit ${app.name}` : 'New mobile app'}
      description="Each app gets a client token for its SDK. Crashes and release health are grouped per app."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="mobile-app-form" loading={save.isPending}>
            {app ? 'Save changes' : 'Create app'}
          </Button>
        </>
      }
    >
      <form id="mobile-app-form" onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Platform" required>
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
            {SDK_PLATFORMS.map((p) => {
              const Icon = PLATFORM_META[p].icon;
              const active = form.platform === p;
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => set('platform', p)}
                  aria-pressed={active}
                  className={clsx(
                    'focus-ring flex cursor-pointer flex-col items-center gap-1.5 rounded-lg border px-2 py-2.5 text-[11px] font-medium transition-colors',
                    active ? 'border-accent-500/60 bg-accent-500/10 text-zinc-50' : 'border-zinc-800 bg-zinc-950/40 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                  )}
                >
                  <Icon className={clsx('size-4', active ? PLATFORM_META[p].text : '')} />
                  <span className="truncate">{p === 'kmp' ? 'Kotlin MP' : MOBILE_PLATFORM_LABELS[p]}</span>
                </button>
              );
            })}
          </div>
        </Field>
        <FormGrid>
          <Field label="Name" required>
            <Input
              value={form.name}
              placeholder="Acme Shop iOS"
              required
              maxLength={100}
              onChange={(e) => {
                const name = e.target.value;
                setForm((f) => ({ ...f, name, service: serviceTouched ? f.service : slug(name) }));
              }}
            />
          </Field>
          <Field label="Service" required hint="The SDK's service name; matches crashes, symbols and backend traces.">
            <Input
              value={form.service}
              placeholder="acme-shop-ios"
              required
              mono
              maxLength={100}
              onChange={(e) => {
                setServiceTouched(true);
                set('service', e.target.value);
              }}
            />
          </Field>
          <Field label="Environment">
            <Input value={form.env} placeholder="production" mono maxLength={50} onChange={(e) => set('env', e.target.value)} />
          </Field>
          <Field label="Bundle or package id">
            <Input value={form.bundleId} placeholder="com.acme.shop" mono maxLength={200} onChange={(e) => set('bundleId', e.target.value)} />
          </Field>
        </FormGrid>
        <Field
          label="Datadog application ids"
          hint="Optional. The RUM application id your SDK already sends (comma separated); events with these ids are routed to this app even without its client token."
        >
          <Input value={form.ddApplicationIds} placeholder="a1b2c3d4-…" mono onChange={(e) => set('ddApplicationIds', e.target.value)} />
        </Field>
        <Field label="Page this service" hint="Release health monitors page this service's escalation policy unless a monitor names another.">
          <Select
            value={form.serviceId}
            onChange={(e) => set('serviceId', e.target.value)}
            placeholder="No default service"
            options={services.map((s) => ({ value: s.id, label: s.name }))}
          />
        </Field>
        <Toggle
          checked={form.requireToken}
          onChange={(v) => set('requireToken', v)}
          label="Require the client token"
          description="Reject events without this app's client token. Turn off to also accept events that only carry one of the Datadog application ids above (for SDK builds that still send their Datadog client token)."
        />
      </form>
    </Modal>
  );
}
