import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useId, useMemo, type ReactNode } from 'react';
import {
  ENTITY_FIELDS,
  ruleQueries,
  SIEM_PACKS,
  SIEM_RULE_TYPE_META,
  SIEM_RULE_TYPES,
  type SiemRuleDefinition,
  type SiemRuleType,
  type SequenceStep,
} from '@shared/siem';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatNumber, pluralize } from '../../lib/format';
import { useDebounced } from '../../lib/hooks';
import { useIntelLists, useRulePreview } from './api';
import { LogSamples, logsUrl, RULE_TYPE_ICONS } from './common';
import { Link } from 'react-router';

const DAY = 86_400_000;

/** Starting definition for a rule type, keeping the query the user already wrote. */
export function defaultDefinition(type: SiemRuleType, query?: string): SiemRuleDefinition {
  switch (type) {
    case 'threshold':
      return { type, query: query || 'source:sshd @evt.name:authentication @evt.outcome:failure', groupBy: ['@network.client.ip'], measure: 'count', operator: '>=', threshold: 10, windowMinutes: 10, cases: [] };
    case 'new_value':
      return { type, query: query || 'source:okta @eventType:user.session.start @outcome.result:SUCCESS', field: '@network.client.geoip.country.iso_code', groupBy: ['@actor.alternateId'], learningDays: 7, forgetDays: 30 };
    case 'anomaly':
      return { type, query: query || 'source:cloudtrail @eventSource:s3.amazonaws.com @eventName:GetObject', groupBy: ['@userIdentity.userName'], measure: 'count', bucketMinutes: 15, baselineHours: 168, sensitivity: 3, minValue: 100 };
    case 'impossible_travel':
      return {
        type,
        query: query || 'source:okta @eventType:user.session.start @outcome.result:SUCCESS',
        userField: '@actor.alternateId',
        ipField: '@client.ipAddress',
        countryField: '@network.client.geoip.country.iso_code',
        maxSpeedKmh: 900,
        minDistanceKm: 500,
        baselineLocations: true,
      };
    case 'sequence':
      return {
        type,
        steps: [
          { name: 'failures', query: query || 'source:sshd @evt.name:authentication @evt.outcome:failure', entityField: '@network.client.ip', minCount: 5 },
          { name: 'success', query: 'source:sshd @evt.name:authentication @evt.outcome:success', entityField: '@network.client.ip', minCount: 1 },
        ],
        withinMinutes: 30,
      };
    case 'threat_intel':
      return { type, query: query || '*', fields: ['@network.client.ip', '@sourceIPAddress', '@client.ipAddress'], listIds: [] };
  }
}

/** Field names users are likely to group by, from entity conventions and content pack docs. */
export const FIELD_SUGGESTIONS: string[] = [
  ...new Set([...Object.values(ENTITY_FIELDS).flat(), ...SIEM_PACKS.flatMap((p) => p.fields.map((f) => f.field)).filter((f) => !f.includes('*'))]),
];

// ------------------------------------------------------------------------------------ type picker

export function RuleTypePicker({ value, onChange, disabled }: { value: SiemRuleType; onChange: (t: SiemRuleType) => void; disabled?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-3" role="radiogroup" aria-label="Detection method">
      {SIEM_RULE_TYPES.map((t) => {
        const Icon = RULE_TYPE_ICONS[t];
        const active = t === value;
        return (
          <button
            key={t}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(t)}
            className={clsx(
              'focus-ring flex cursor-pointer flex-col gap-1 rounded-lg border p-3 text-left transition-colors disabled:cursor-default',
              active ? 'border-accent-500/60 bg-accent-500/[0.08] ring-1 ring-accent-500/30' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900',
            )}
          >
            <span className={clsx('flex items-center gap-1.5 text-[13px] font-medium', active ? 'text-zinc-50' : 'text-zinc-200')}>
              <Icon className={clsx('size-4', active ? 'text-accent-300' : 'text-zinc-500')} />
              {SIEM_RULE_TYPE_META[t].label}
            </span>
            <span className="text-[11px] leading-snug text-zinc-500">{SIEM_RULE_TYPE_META[t].description}</span>
          </button>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------------------------ inputs

function QueryInput({ value, onChange, label = 'Search query', hint }: { value: string; onChange: (v: string) => void; label?: string; hint?: ReactNode }) {
  return (
    <Field label={label} hint={hint ?? 'Log search syntax, the same as the Log Explorer: source:cloudtrail @eventName:(StopLogging OR DeleteTrail) -@errorCode:*'}>
      <Textarea mono rows={2} value={value} onChange={(e) => onChange(e.target.value)} placeholder="source:cloudtrail @eventName:ConsoleLogin" spellCheck={false} />
    </Field>
  );
}

function FieldInput({ value, onChange, placeholder }: { value: string | undefined; onChange: (v: string | undefined) => void; placeholder?: string }) {
  const id = useId();
  return (
    <>
      <Input mono value={value ?? ''} onChange={(e) => onChange(e.target.value.trim() ? e.target.value : undefined)} placeholder={placeholder ?? '@usr.email'} list={id} spellCheck={false} />
      <datalist id={id}>
        {FIELD_SUGGESTIONS.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
    </>
  );
}

function GroupByInput({ value, onChange, label = 'Group by', hint }: { value: string[]; onChange: (v: string[]) => void; label?: string; hint?: ReactNode }) {
  return (
    <Field label={label} hint={hint ?? 'Up to 3 fields. Each distinct combination is tracked separately and opens its own signal.'}>
      <TagInput value={value} onChange={(v) => onChange(v.slice(0, 3))} suggestions={FIELD_SUGGESTIONS} placeholder="@usr.email" max={3} />
    </Field>
  );
}

const num = (v: number | null, fallback: number) => (v === null ? fallback : v);

// ------------------------------------------------------------------------------------ definition form

export function DefinitionForm({ def, onChange }: { def: SiemRuleDefinition; onChange: (d: SiemRuleDefinition) => void }) {
  const set = <T extends SiemRuleDefinition>(patch: Partial<T>) => onChange({ ...def, ...patch } as SiemRuleDefinition);
  switch (def.type) {
    case 'threshold':
      return (
        <div className="flex flex-col gap-4">
          <QueryInput value={def.query} onChange={(query) => set({ query })} />
          <GroupByInput value={def.groupBy} onChange={(groupBy) => set({ groupBy })} />
          <Field label="Condition" hint="Evaluated every 30 seconds over the rolling window, for each group.">
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span>Signal when the</span>
              <Select
                inputSize="sm"
                className="w-48"
                value={def.measure}
                onChange={(e) => set({ measure: e.target.value as 'count' | 'cardinality' })}
                options={[
                  { value: 'count', label: 'number of logs' },
                  { value: 'cardinality', label: 'number of distinct' },
                ]}
              />
              {def.measure === 'cardinality' && (
                <div className="w-52">
                  <FieldInput value={def.field} onChange={(field) => set({ field })} placeholder="@usr.name" />
                </div>
              )}
              <span>is</span>
              <Select
                inputSize="sm"
                className="w-20"
                value={def.operator}
                onChange={(e) => set({ operator: e.target.value as '>' | '>=' })}
                options={[
                  { value: '>=', label: '≥' },
                  { value: '>', label: '>' },
                ]}
              />
              <NumberInput inputSize="sm" className="w-24" min={0} value={def.threshold} onChange={(v) => set({ threshold: num(v, 0) })} />
              <span>within</span>
              <NumberInput inputSize="sm" className="w-28" min={1} max={1440} value={def.windowMinutes} onChange={(v) => set({ windowMinutes: num(v, 1) })} suffix="min" />
            </div>
          </Field>
        </div>
      );
    case 'new_value':
      return (
        <div className="flex flex-col gap-4">
          <QueryInput value={def.query} onChange={(query) => set({ query })} />
          <FormGrid>
            <Field label="Detect new values of" hint="A country, an IP address, an API key, a user agent…">
              <FieldInput value={def.field} onChange={(field) => set({ field: field ?? '' })} placeholder="@network.client.geoip.country.iso_code" />
            </Field>
            <GroupByInput value={def.groupBy} onChange={(groupBy) => set({ groupBy })} label="For each" hint="Values are learned per group (per user…). Leave empty to learn them globally." />
          </FormGrid>
          <FormGrid>
            <Field label="Learning period" hint="Values a group shows during its first days are learned without a signal.">
              <NumberInput min={0} max={30} value={def.learningDays} onChange={(v) => set({ learningDays: num(v, 0) })} suffix="days" />
            </Field>
            <Field label="Forget after" hint="A value unseen this long signals again when it comes back.">
              <NumberInput min={1} max={90} value={def.forgetDays} onChange={(v) => set({ forgetDays: num(v, 30) })} suffix="days" />
            </Field>
          </FormGrid>
        </div>
      );
    case 'anomaly':
      return (
        <div className="flex flex-col gap-4">
          <QueryInput value={def.query} onChange={(query) => set({ query })} />
          <GroupByInput value={def.groupBy} onChange={(groupBy) => set({ groupBy })} />
          <FormGrid>
            <Field label="Measure">
              <SegmentedControl
                size="sm"
                value={def.measure}
                onChange={(measure) => set({ measure })}
                options={[
                  { value: 'count', label: 'Log count' },
                  { value: 'sum', label: 'Sum of a field' },
                ]}
              />
            </Field>
            {def.measure === 'sum' && (
              <Field label="Field" hint="Numeric, e.g. @network.bytes_written">
                <FieldInput value={def.field} onChange={(field) => set({ field })} placeholder="@network.bytes_written" />
              </Field>
            )}
          </FormGrid>
          <FormGrid cols={4}>
            <Field label="Bucket">
              <NumberInput min={1} max={1440} value={def.bucketMinutes} onChange={(v) => set({ bucketMinutes: num(v, 15) })} suffix="min" />
            </Field>
            <Field label="Baseline" hint="History compared against">
              <NumberInput min={1} max={336} value={def.baselineHours} onChange={(v) => set({ baselineHours: num(v, 168) })} suffix="hours" />
            </Field>
            <Field label="Sensitivity" hint="Standard deviations">
              <NumberInput min={0.5} max={20} step={0.5} value={def.sensitivity} onChange={(v) => set({ sensitivity: num(v, 3) })} suffix="σ" />
            </Field>
            <Field label="Ignore below" hint="Minimum bucket value">
              <NumberInput min={0} value={def.minValue} onChange={(v) => set({ minValue: num(v, 0) })} />
            </Field>
          </FormGrid>
        </div>
      );
    case 'impossible_travel':
      return (
        <div className="flex flex-col gap-4">
          <QueryInput value={def.query} onChange={(query) => set({ query })} label="Successful logins" />
          <FormGrid>
            <Field label="User field">
              <FieldInput value={def.userField} onChange={(userField) => set({ userField: userField ?? '' })} placeholder="@usr.email" />
            </Field>
            <Field label="IP address field">
              <FieldInput value={def.ipField} onChange={(ipField) => set({ ipField: ipField ?? '' })} placeholder="@network.client.ip" />
            </Field>
          </FormGrid>
          <FormGrid cols={3}>
            <Field label="Country code field" hint="ISO 3166 alpha-2 (US, DE…)">
              <FieldInput value={def.countryField} onChange={(countryField) => set({ countryField })} placeholder="@network.client.geoip.country.iso_code" />
            </Field>
            <Field label="Latitude field" hint="Optional, more precise">
              <FieldInput value={def.latitudeField} onChange={(latitudeField) => set({ latitudeField })} placeholder="@network.client.geoip.location.lat" />
            </Field>
            <Field label="Longitude field">
              <FieldInput value={def.longitudeField} onChange={(longitudeField) => set({ longitudeField })} placeholder="@network.client.geoip.location.lon" />
            </Field>
          </FormGrid>
          <FormGrid>
            <Field label="Impossible above" hint="Airliners cruise near 900 km/h.">
              <NumberInput min={10} max={100000} value={def.maxSpeedKmh} onChange={(v) => set({ maxSpeedKmh: num(v, 900) })} suffix="km/h" />
            </Field>
            <Field label="Ignore trips shorter than" hint="Geolocation is imprecise.">
              <NumberInput min={0} max={20000} value={def.minDistanceKm} onChange={(v) => set({ minDistanceKm: num(v, 500) })} suffix="km" />
            </Field>
          </FormGrid>
          <Toggle
            checked={def.baselineLocations}
            onChange={(baselineLocations) => set({ baselineLocations })}
            label="Ignore countries the user has logged in from before"
            description="Cuts noise from VPNs and frequent travellers."
          />
        </div>
      );
    case 'sequence':
      return <SequenceForm def={def} onChange={onChange} />;
    case 'threat_intel':
      return <IntelForm def={def} onChange={onChange} />;
  }
}

function SequenceForm({ def, onChange }: { def: Extract<SiemRuleDefinition, { type: 'sequence' }>; onChange: (d: SiemRuleDefinition) => void }) {
  const setStep = (i: number, patch: Partial<SequenceStep>) => onChange({ ...def, steps: def.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, by: number) => {
    const steps = [...def.steps];
    const [s] = steps.splice(i, 1);
    steps.splice(i + by, 0, s!);
    onChange({ ...def, steps });
  };
  return (
    <div className="flex flex-col gap-3">
      <ol className="flex flex-col gap-3">
        {def.steps.map((s, i) => (
          <li key={i} className="relative rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
            <div className="mb-3 flex items-center gap-2">
              <span className="flex size-5 items-center justify-center rounded-full bg-accent-500/15 text-[11px] font-semibold text-accent-200">{String.fromCharCode(97 + i)}</span>
              <Input inputSize="sm" className="w-48" value={s.name} onChange={(e) => setStep(i, { name: e.target.value })} placeholder="Step name" aria-label={`Step ${i + 1} name`} />
              <span className="text-[11px] text-zinc-500">{i === 0 ? 'happens first' : 'then, by the same entity'}</span>
              <div className="ml-auto flex items-center gap-0.5">
                <button type="button" disabled={i === 0} onClick={() => move(i, -1)} className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-default disabled:opacity-30" aria-label="Move step up">
                  <ArrowUp className="size-3.5" />
                </button>
                <button type="button" disabled={i === def.steps.length - 1} onClick={() => move(i, 1)} className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-default disabled:opacity-30" aria-label="Move step down">
                  <ArrowDown className="size-3.5" />
                </button>
                <button
                  type="button"
                  disabled={def.steps.length <= 2}
                  onClick={() => onChange({ ...def, steps: def.steps.filter((_, j) => j !== i) })}
                  className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-300 disabled:cursor-default disabled:opacity-30"
                  aria-label="Remove step"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            </div>
            <div className="flex flex-col gap-3">
              <Textarea mono rows={2} value={s.query} onChange={(e) => setStep(i, { query: e.target.value })} placeholder="source:sshd @evt.outcome:failure" aria-label={`Step ${i + 1} query`} spellCheck={false} />
              <FormGrid>
                <Field label="Entity field" hint="Links this step to the others (may differ per step).">
                  <FieldInput value={s.entityField} onChange={(entityField) => setStep(i, { entityField: entityField ?? '' })} placeholder="@network.client.ip" />
                </Field>
                <Field label="At least" hint="Matching logs needed for the step to count.">
                  <NumberInput min={1} max={1000} value={s.minCount} onChange={(v) => setStep(i, { minCount: num(v, 1) })} suffix={s.minCount === 1 ? 'log' : 'logs'} />
                </Field>
              </FormGrid>
            </div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus />}
          disabled={def.steps.length >= 5}
          onClick={() => onChange({ ...def, steps: [...def.steps, { name: `step ${def.steps.length + 1}`, query: '', entityField: def.steps[def.steps.length - 1]?.entityField ?? '', minCount: 1 }] })}
        >
          Add step
        </Button>
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          All steps within
          <NumberInput inputSize="sm" className="w-28" min={1} max={1440} value={def.withinMinutes} onChange={(v) => onChange({ ...def, withinMinutes: num(v, 30) })} suffix="min" />
        </div>
      </div>
    </div>
  );
}

function IntelForm({ def, onChange }: { def: Extract<SiemRuleDefinition, { type: 'threat_intel' }>; onChange: (d: SiemRuleDefinition) => void }) {
  const lists = useIntelLists();
  return (
    <div className="flex flex-col gap-4">
      <QueryInput value={def.query} onChange={(query) => onChange({ ...def, query })} label="Logs to check" hint="Use * to check every log, or narrow it to a source." />
      <Field label="Fields holding IP addresses or domains" hint="Up to 10. Domains are also extracted from URLs.">
        <TagInput value={def.fields} onChange={(fields) => onChange({ ...def, fields: fields.slice(0, 10) })} suggestions={FIELD_SUGGESTIONS} placeholder="@network.client.ip" max={10} />
      </Field>
      <Field
        label="Indicator lists"
        hint={
          <>
            Leave empty to match every enabled list. <Link to="/security/intel" className="text-accent-300 hover:text-accent-200">Manage threat intel</Link>
          </>
        }
      >
        <MultiSelect
          value={def.listIds}
          onChange={(listIds) => onChange({ ...def, listIds })}
          placeholder="Every enabled list"
          options={(lists.data ?? []).map((l) => ({ value: l.id, label: l.name, hint: `${pluralize(l.indicators, 'indicator')}${l.enabled ? '' : ' · disabled'}` }))}
        />
      </Field>
    </div>
  );
}

// ------------------------------------------------------------------------------------ preview

/** Live counts and samples for each query of the rule over the last 24 hours. */
export function QueryPreview({ def, suppressionQuery }: { def: SiemRuleDefinition; suppressionQuery?: string }) {
  const key = JSON.stringify({ q: ruleQueries(def), s: suppressionQuery ?? '' });
  const debouncedKey = useDebounced(key, 600);
  const body = useMemo(() => {
    const { q, s } = JSON.parse(debouncedKey) as { q: { name: string; query: string }[]; s: string };
    if (!q.some((x) => x.query.trim())) return null;
    const to = Math.ceil(Date.now() / 60_000) * 60_000;
    // The preview endpoint only needs the queries; a minimal definition of the same shape carries them.
    const definition: SiemRuleDefinition =
      def.type === 'sequence'
        ? { type: 'sequence', steps: q.map((x) => ({ name: x.name, query: x.query, entityField: 'host', minCount: 1 })), withinMinutes: 60 }
        : { type: 'threshold', query: q[0]?.query ?? '', groupBy: [], measure: 'count', operator: '>=', threshold: 1, windowMinutes: 5 };
    return { definition, suppression: s ? { query: s } : undefined, from: to - DAY, to };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedKey]);
  const preview = useRulePreview(body);
  const stale = key !== debouncedKey || preview.isFetching;

  if (!body) return <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs text-zinc-500">Write a query to preview matching logs.</div>;
  if (preview.error && !preview.data) return <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-4 py-3 text-xs text-rose-200">{errorMessage(preview.error)}</div>;
  const data = preview.data;
  return (
    <div className={clsx('flex flex-col gap-3 transition-opacity', stale && data && 'opacity-60')}>
      {!data ? (
        <div className="flex items-center gap-2 px-1 py-4 text-xs text-zinc-500">
          <Spinner className="size-3.5" /> Searching the last 24 hours…
        </div>
      ) : (
        data.queries.map((q) => (
          <div key={q.name} className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/40">
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
              <span className="flex size-5 items-center justify-center rounded-full bg-zinc-800 text-[11px] font-semibold text-zinc-300">{q.name.length === 1 ? q.name : '•'}</span>
              {q.name.length > 1 && <span className="text-xs font-medium text-zinc-300">{q.name}</span>}
              {q.error ? (
                <span className="text-xs text-rose-300">{q.error}</span>
              ) : (
                <span className="text-xs text-zinc-400">
                  <span className="tabular font-medium text-zinc-100">{formatNumber(q.count)}</span> matching log{q.count === 1 ? '' : 's'} in the last 24 hours
                </span>
              )}
              {!q.error && q.query.trim() && (
                <Link to={logsUrl(q.query, data.from, data.to)} className="ml-auto text-[11px] text-accent-300 hover:text-accent-200">
                  Open in Log Explorer
                </Link>
              )}
            </div>
            {!q.error && (
              <>
                <div className="px-3 pt-2">
                  <TimeseriesChart
                    series={[{ key: 'logs', label: 'Logs', color: '#818cf8', points: q.histogram.map((h) => [h.t, h.count] as [number, number]) }]}
                    type="bars"
                    height={56}
                    from={data.from}
                    to={data.to}
                    legend="none"
                    emptyLabel="No matching logs"
                  />
                </div>
                <LogSamples logs={q.samples} max={5} compact empty="No matching logs in the last 24 hours." />
              </>
            )}
          </div>
        ))
      )}
    </div>
  );
}
