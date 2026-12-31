// App settings: details, page width, allowed iframe origins, "Open in app" launch rules and URL parameters.
import { nameError, type AppContextParam, type AppSettings } from '@shared/appbuilder';
import { INCIDENT_SEVERITIES } from '@shared/incidents';
import { ALERT_SEVERITIES } from '@shared/workflows';
import { Plus, Settings2, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Tabs } from '../../../components/data';
import { Checkbox, Field, Input, MultiSelect, SegmentedControl, TagInput, Toggle } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button, IconButton } from '../../../components/ui';
import { useServices } from '../../../lib/hooks';
import { useApps } from '../api';
import { AppMetaForm, metaInput, metaOf, type MetaDraft } from '../meta';
import type { EditorState } from './useEditor';

type Tab = 'details' | 'layout' | 'launch' | 'params';
const ORIGIN_RE = /^https?:\/\/[^/\s]+$/i;

function paramErrors(params: AppContextParam[]): (string | null)[] {
  const seen = new Set<string>();
  return params.map((p) => {
    const err = nameError(p.name, 'Parameter');
    if (err) return err;
    if (['alertId', 'incidentId', 'service', 'preview'].includes(p.name)) return `"${p.name}" is set by Opsvorn`;
    if (seen.has(p.name)) return 'Used twice';
    seen.add(p.name);
    return null;
  });
}

/** Drops empty values so unchanged settings stay out of the saved definition. */
function cleanSettings(s: AppSettings): AppSettings {
  const launch = s.launch ?? {};
  const out: AppSettings = {};
  if (s.maxWidth && s.maxWidth !== 'wide') out.maxWidth = s.maxWidth;
  if (s.iframeOrigins?.length) out.iframeOrigins = s.iframeOrigins.map((o) => o.replace(/\/+$/, ''));
  if (s.params?.length) out.params = s.params.map((p) => ({ name: p.name, ...(p.label ? { label: p.label } : {}), ...(p.required ? { required: true } : {}) }));
  if (launch.alerts || launch.incidents) {
    out.launch = {
      ...(launch.alerts ? { alerts: true } : {}),
      ...(launch.incidents ? { incidents: true } : {}),
      ...(launch.serviceIds?.length ? { serviceIds: launch.serviceIds } : {}),
      ...(launch.severities?.length ? { severities: launch.severities } : {}),
    };
  }
  return out;
}

export function SettingsDialog({ open, onClose, ed }: { open: boolean; onClose: () => void; ed: EditorState }) {
  const [tab, setTab] = useState<Tab>('details');
  const [meta, setMeta] = useState<MetaDraft>(() => metaOf(ed.app));
  const [settings, setSettings] = useState<AppSettings>(() => ed.def.settings ?? {});
  const [seen, setSeen] = useState(open);
  if (seen !== open) {
    setSeen(open);
    if (open) {
      setMeta(metaOf(ed.app));
      setSettings(ed.def.settings ?? {});
    }
  }
  const [busy, setBusy] = useState(false);
  const apps = useApps();
  const services = useServices();
  const folders = useMemo(() => [...new Set((apps.data ?? []).map((a) => a.folder).filter(Boolean))].sort(), [apps.data]);
  const params = settings.params ?? [];
  const errors = paramErrors(params);
  const badOrigins = (settings.iframeOrigins ?? []).filter((o) => !ORIGIN_RE.test(o.replace(/\/+$/, '')));
  const invalid = !meta.name.trim() || errors.some(Boolean) || badOrigins.length > 0;
  const launch = settings.launch ?? {};
  const setLaunch = (patch: Partial<NonNullable<AppSettings['launch']>>) => setSettings({ ...settings, launch: { ...launch, ...patch } });
  const setParam = (i: number, patch: Partial<AppContextParam>) => setSettings({ ...settings, params: params.map((p, j) => (j === i ? { ...p, ...patch } : p)) });

  const save = async () => {
    setBusy(true);
    try {
      const next = cleanSettings(settings);
      if (JSON.stringify(next) !== JSON.stringify(cleanSettings(ed.def.settings ?? {}))) ed.apply((d) => ({ ...d, settings: next }));
      const before = JSON.stringify(metaInput(metaOf(ed.app)));
      if (JSON.stringify(metaInput(meta)) !== before && !(await ed.saveMeta(metaInput(meta)))) return;
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="App settings"
      icon={<Settings2 />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} disabled={invalid} onClick={() => void save()}>
            Save settings
          </Button>
        </>
      }
    >
      <Tabs
        className="mb-4"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'details', label: 'Details' },
          { value: 'layout', label: 'Layout' },
          { value: 'launch', label: 'Open in app' },
          { value: 'params', label: 'Parameters', count: params.length || null },
        ]}
      />
      {tab === 'details' && <AppMetaForm value={meta} onChange={setMeta} folders={folders} />}
      {tab === 'layout' && (
        <div className="flex flex-col gap-4">
          <Field label="Page width" hint="How wide the app grows on large screens">
            <SegmentedControl
              value={settings.maxWidth ?? 'wide'}
              onChange={(maxWidth) => setSettings({ ...settings, maxWidth })}
              options={[
                { value: 'narrow', label: 'Narrow' },
                { value: 'wide', label: 'Wide' },
                { value: 'full', label: 'Full width' },
              ]}
            />
          </Field>
          <Field
            label="Allowed iframe origins"
            hint="Iframe components may only load pages from these origins, like https://dashboards.example.com. Opsvorn's own pages are never allowed."
            error={badOrigins.length ? `Not an origin: ${badOrigins.join(', ')}` : undefined}
          >
            <TagInput value={settings.iframeOrigins ?? []} onChange={(iframeOrigins) => setSettings({ ...settings, iframeOrigins })} placeholder="https://…" />
          </Field>
        </div>
      )}
      {tab === 'launch' && (
        <div className="flex flex-col gap-4">
          <p className="text-xs text-zinc-400">
            Offer this app in the <span className="text-zinc-200">Open in app</span> menu of matching alerts and incidents. It opens with <code className="text-zinc-300">context.alert</code> or{' '}
            <code className="text-zinc-300">context.incident</code> filled in. Changes take effect when you publish.
          </p>
          <Toggle checked={Boolean(launch.alerts)} onChange={(alerts) => setLaunch({ alerts })} label="On alerts" description="Acknowledge, resolve or dig into the alert from the app" />
          <Toggle checked={Boolean(launch.incidents)} onChange={(incidents) => setLaunch({ incidents })} label="On incidents" description="Run incident tooling with the incident at hand" />
          <Field label="Only for these services" hint="Leave empty to offer it everywhere">
            <MultiSelect
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
              value={launch.serviceIds ?? []}
              onChange={(serviceIds) => setLaunch({ serviceIds })}
              placeholder="All services"
            />
          </Field>
          <Field label="Only for these severities" hint="Alert severities or incident severities; empty means all">
            <MultiSelect
              options={[...ALERT_SEVERITIES, ...INCIDENT_SEVERITIES].map((s) => ({ value: s, label: s }))}
              value={launch.severities ?? []}
              onChange={(severities) => setLaunch({ severities })}
              placeholder="All severities"
            />
          </Field>
        </div>
      )}
      {tab === 'params' && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-zinc-400">
            Values the app reads from its link, like <code className="text-zinc-300">?region=eu</code>, as <code className="text-zinc-300">context.params.region</code>. People opening the app
            without a required parameter are asked for it.
          </p>
          {params.map((p, i) => (
            <div key={i} className="flex items-start gap-2">
              <Field label={i === 0 ? 'Name' : undefined} error={errors[i] ?? undefined} className="flex-1">
                <Input inputSize="sm" mono value={p.name} onChange={(e) => setParam(i, { name: e.target.value.trim() })} placeholder="region" />
              </Field>
              <Field label={i === 0 ? 'Label' : undefined} className="flex-1">
                <Input inputSize="sm" value={p.label ?? ''} onChange={(e) => setParam(i, { label: e.target.value })} placeholder="Region" />
              </Field>
              <div className={i === 0 ? 'pt-7' : 'pt-1.5'}>
                <Checkbox checked={Boolean(p.required)} onChange={(required) => setParam(i, { required })} label="Required" />
              </div>
              <div className={i === 0 ? 'pt-6' : 'pt-0.5'}>
                <IconButton label="Remove parameter" size="sm" onClick={() => setSettings({ ...settings, params: params.filter((_, j) => j !== i) })}>
                  <Trash2 />
                </IconButton>
              </div>
            </div>
          ))}
          <div>
            <Button size="sm" variant="secondary" icon={<Plus />} disabled={params.length >= 20} onClick={() => setSettings({ ...settings, params: [...params, { name: '' }] })}>
              Add parameter
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
