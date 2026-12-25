import { Plus, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { DEFAULT_CI_SETTINGS, DEFAULT_DORA_SETTINGS, type CiSettings, type DoraSettings, type DoraThresholds } from '@shared/devtools';
import { ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Select, TagInput, useTagDraft } from '../../components/form';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { useServices } from '../../lib/hooks';
import { useDevtoolsFacets, useDevtoolsSettings, useSaveDevtoolsSettings } from './api';
import { BAND_META } from './parts';

const THRESHOLD_ROWS: Array<{ key: keyof DoraThresholds; label: string; unit: string; hint: string; step: number }> = [
  { key: 'frequencyPerDay', label: 'Deployment frequency', unit: 'deploys/day', hint: 'At least this many successful deploys per service per day', step: 0.01 },
  { key: 'leadTimeHours', label: 'Lead time for changes', unit: 'hours', hint: 'At most this median, first commit to production', step: 1 },
  { key: 'changeFailurePct', label: 'Change failure rate', unit: '%', hint: 'At most this share of deploys failing', step: 0.5 },
  { key: 'recoveryHours', label: 'Failed deployment recovery', unit: 'hours', hint: 'At most this median time to recover', step: 0.5 },
];

const BAND_KEYS = ['elite', 'high', 'medium'] as const;

function Tags({ value }: { value: string[] }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-1">
      {value.length ? value.map((v) => <Badge key={v}>{v}</Badge>) : <span className="text-xs text-zinc-500">None</span>}
    </div>
  );
}

export function SettingsView() {
  const typing = useTagDraft();
  const q = useDevtoolsSettings();
  const isAdmin = useCan('admin');
  const services = useServices();
  const facets = useDevtoolsFacets();
  const save = useSaveDevtoolsSettings();
  const [dora, setDora] = useState<DoraSettings>(DEFAULT_DORA_SETTINGS);
  const [ci, setCi] = useState<CiSettings>(DEFAULT_CI_SETTINGS);

  useEffect(() => {
    if (q.data) {
      setDora(q.data.dora);
      setCi(q.data.ci);
    }
  }, [q.data]);

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;

  const dirty = q.data ? JSON.stringify(q.data.dora) !== JSON.stringify(dora) || JSON.stringify(q.data.ci) !== JSON.stringify(ci) : false;
  const ro = !isAdmin;
  const setBand = (key: keyof DoraThresholds, band: (typeof BAND_KEYS)[number], v: number | null) =>
    setDora((d) => ({ ...d, thresholds: { ...d.thresholds, [key]: { ...d.thresholds[key], [band]: v ?? 0 } } }));
  const serviceOptions = (services.data ?? []).map((s) => ({ value: s.id, label: s.name }));

  return (
    <div className="flex flex-col gap-4">
      {ro && <p className="text-xs text-zinc-500">Only admins can change these settings.</p>}
      <SectionCard title="Change failures" description="How Opsvorn decides that a production deploy failed. A deploy that fails to roll out always counts.">
        <FormGrid cols={2}>
          <Field label="Production environments" hint="DORA metrics count deploys to these environments.">
            {ro ? <Tags value={dora.prodEnvs} /> : <TagInput value={dora.prodEnvs} onChange={(v) => setDora({ ...dora, prodEnvs: v })} suggestions={facets.data?.envs} placeholder="prod" />}
          </Field>
          <Field label="Hotfix labels" hint="A pull request or deploy with one of these labels marks the previous deploy as failed.">
            {ro ? <Tags value={dora.hotfixLabels} /> : <TagInput value={dora.hotfixLabels} onChange={(v) => setDora({ ...dora, hotfixLabels: v })} placeholder="hotfix" />}
          </Field>
          <Field label="Rollback window" hint="Deploying an older version within this window marks the replaced deploys as failed.">
            <NumberInput value={dora.rollbackWindowHours} onChange={(v) => setDora({ ...dora, rollbackWindowHours: v ?? 0 })} min={0} max={720} suffix="hours" disabled={ro} />
          </Field>
          <Field label="Alert window" hint="An alert on the service's on-call service within this window marks the deploy as failed.">
            <NumberInput value={dora.alertWindowMinutes} onChange={(v) => setDora({ ...dora, alertWindowMinutes: v ?? 0 })} min={0} max={1440} suffix="minutes" disabled={ro} />
          </Field>
        </FormGrid>
      </SectionCard>

      <SectionCard
        title="On-call services"
        description={
          <>
            Alerts count against a deploy when its service has the same name as an <Link to="/services" className="text-accent-300 hover:underline">on-call service</Link>. Add pairs where the
            names differ.
          </>
        }
        actions={
          !ro && (
            <Button size="sm" icon={<Plus />} onClick={() => setDora({ ...dora, serviceMap: [...dora.serviceMap, { service: '', oncallServiceId: '' }] })}>
              Add pair
            </Button>
          )
        }
      >
        {dora.serviceMap.length === 0 ? (
          <p className="text-xs text-zinc-500">No explicit pairs: services match by name.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {dora.serviceMap.map((m, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input
                  className="flex-1"
                  value={m.service}
                  list="devtools-services"
                  placeholder="Telemetry service"
                  disabled={ro}
                  onChange={(e) => setDora({ ...dora, serviceMap: dora.serviceMap.map((x, j) => (j === i ? { ...x, service: e.target.value } : x)) })}
                />
                <span className="text-xs text-zinc-500">pages</span>
                <Select
                  className="flex-1"
                  value={m.oncallServiceId}
                  options={serviceOptions}
                  placeholder="On-call service…"
                  disabled={ro}
                  onChange={(e) => setDora({ ...dora, serviceMap: dora.serviceMap.map((x, j) => (j === i ? { ...x, oncallServiceId: e.target.value } : x)) })}
                />
                {!ro && (
                  <IconButton label="Remove" onClick={() => setDora({ ...dora, serviceMap: dora.serviceMap.filter((_, j) => j !== i) })}>
                    <Trash2 className="size-4" />
                  </IconButton>
                )}
              </div>
            ))}
            <datalist id="devtools-services">
              {(facets.data?.services ?? []).map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </div>
        )}
      </SectionCard>

      <SectionCard title="Performance bands" description="Thresholds of the elite, high and medium bands; anything past medium is low. The defaults follow the published DORA research clusters.">
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-left text-[11px] tracking-wide text-zinc-500 uppercase">
                <th className="py-1.5 pr-3 font-medium">Metric</th>
                {BAND_KEYS.map((b) => (
                  <th key={b} className="px-2 py-1.5 font-medium" style={{ color: inkColor(BAND_META[b].color) }}>
                    {BAND_META[b].label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {THRESHOLD_ROWS.map((r) => (
                <tr key={r.key} className="border-t border-zinc-800/60">
                  <td className="py-2 pr-3">
                    <div className="text-zinc-200">{r.label}</div>
                    <div className="text-[11px] text-zinc-500">{r.hint}</div>
                  </td>
                  {BAND_KEYS.map((b) => (
                    <td key={b} className="px-2 py-2">
                      <NumberInput value={dora.thresholds[r.key][b]} onChange={(v) => setBand(r.key, b, v)} min={0} step={r.step} suffix={r.unit} disabled={ro} inputSize="sm" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      <SectionCard title="CI Visibility" description="Retention of pipeline runs, jobs and test results, and the window of flaky and failing test rates.">
        <FormGrid cols={2}>
          <Field label="Retention">
            <NumberInput value={ci.retentionDays} onChange={(v) => setCi({ ...ci, retentionDays: v ?? 1 })} min={1} max={730} suffix="days" disabled={ro} />
          </Field>
          <Field label="Flaky test window">
            <NumberInput value={ci.flakyWindowDays} onChange={(v) => setCi({ ...ci, flakyWindowDays: v ?? 1 })} min={1} max={90} suffix="days" disabled={ro} />
          </Field>
          <Field label="Runs kept per repository">
            <NumberInput value={ci.maxRunsPerRepo} onChange={(v) => setCi({ ...ci, maxRunsPerRepo: v ?? 100 })} min={100} max={1_000_000} step={100} disabled={ro} />
          </Field>
          <Field label="Test results kept per repository">
            <NumberInput value={ci.maxTestRunsPerRepo} onChange={(v) => setCi({ ...ci, maxTestRunsPerRepo: v ?? 1000 })} min={1000} max={10_000_000} step={1000} disabled={ro} />
          </Field>
        </FormGrid>
      </SectionCard>

      {!ro && (
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="ghost"
            disabled={!dirty}
            onClick={() => {
              if (q.data) {
                setDora(q.data.dora);
                setCi(q.data.ci);
              }
            }}
          >
            Discard
          </Button>
          <Button
            variant="primary"
            icon={<Save />}
            disabled={!(dirty || typing) || (dora.prodEnvs.length === 0 && !typing)}
            loading={save.isPending}
            onClick={() => save.mutate({ dora: { ...dora, serviceMap: dora.serviceMap.filter((m) => m.service.trim() && m.oncallServiceId) }, ci })}
          >
            Save settings
          </Button>
        </div>
      )}
    </div>
  );
}
