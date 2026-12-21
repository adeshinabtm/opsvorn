import { convertOncall, mapResponders, matchResponders, type ImportedSetup, type OncallPreview, type OncallSetup, type OncallSource } from '@shared/oncall-import';
import { ArrowRight, BookOpen, CalendarClock, Check, FileUp, Layers, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { PageHeader, QueryState, RequireRole } from '../../components/data';
import { Field, Select, Textarea } from '../../components/form';
import { Badge, Button, ButtonLink, Card, CardBody, CardHeader } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatInZone, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { OC, oc } from '../on-call/api';
import { useDirectory, type Member } from '../users/api';
import { restrictionSummary, rotationSummary } from './parts';

const sources: { id: OncallSource; title: string; help: string }[] = [
  { id: 'pagerduty', title: 'PagerDuty', help: 'Select schedule details with schedule_layers. Add user, override, escalation policy and service responses in the same file selection. IDs without emails can be matched by hand.' },
  { id: 'datadog', title: 'Datadog', help: 'Use On-Call API detail responses with included layers, members and users. Select policy responses with steps and targets, and any override responses, at the same time.' },
  { id: 'opsgenie', title: 'Opsgenie', help: 'Use schedule details with rotations, escalation responses and optional overrides. Split overlapping rotations into separate schedules before importing.' },
  { id: 'portable', title: 'Other / portable JSON', help: 'Adapt another tool’s data to the example below. Use email addresses or stable labels for people and exact names for schedules and policies.' },
];
const example = {
  schedules: [{
    name: 'Checkout', timezone: 'America/New_York',
    layers: [{ name: 'Primary', rotationType: 'weekly', shiftLength: 1, startAt: '2026-01-05T14:00:00Z', participants: ['alex@example.com', 'sam@example.com'] }],
  }],
  policies: [{ name: 'Checkout escalation', repeat: 0, steps: [
    { delayMinutes: 5, targets: [{ schedule: 'Checkout' }] },
    { delayMinutes: 10, targets: [{ user: 'backup@example.com' }] },
  ] }],
  services: [{ name: 'Checkout API', escalationPolicy: 'Checkout escalation' }],
};

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`${label} is not valid JSON. Supply a JSON object or an array of exports.`);
  }
}

function Review({ setup, preview }: { setup: OncallSetup; preview: OncallPreview }) {
  const names = new Map(preview.members.map((m) => [m.id, `${m.name} (${m.email})`]));
  const person = (id: string) => names.get(id);
  return (
    <div className="space-y-3 text-sm wrap-anywhere text-zinc-300">
      <h2 className="font-semibold text-zinc-100">
        {pluralize(setup.schedules.length, 'schedule')} · {setup.policies.length} {setup.policies.length === 1 ? 'policy' : 'policies'} · {pluralize(setup.services.length, 'service')}
      </h2>
      {setup.schedules.map((s, i) => {
        const { onCall, gaps } = preview.coverage[i]!;
        const time = (iso: string) => formatInZone(iso, s.timezone, { dateStyle: 'medium', timeStyle: 'short' });
        return (
          <Card key={s.name}>
            <CardHeader icon={<CalendarClock />} title={s.name} description={s.timezone} />
            <CardBody className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span>On call now: {onCall.length ? onCall.map(person).join(', ') : 'Nobody'}</span>
                <Badge tone={gaps ? 'amber' : 'emerald'}>{pluralize(gaps, 'gap')} in 7 days</Badge>
              </div>
              {s.layers.map((l, j) => (
                <div key={j} className="space-y-1 border-t border-zinc-800 pt-3">
                  <p className="font-medium text-zinc-100">{j + 1}. {l.name}</p>
                  <p>{rotationSummary(l)} from {time(l.startAt)}</p>
                  {(l.activeFrom || l.activeUntil) && <p>Coverage: {time(l.activeFrom ?? l.startAt)} to {l.activeUntil ? time(l.activeUntil) : 'ongoing'}</p>}
                  {l.restrictions?.map((r, k) => <p key={k} className="text-zinc-400">{restrictionSummary(r)}</p>)}
                  <p>{l.participants.map(person).join(' → ')}</p>
                </div>
              ))}
              {s.overrides.map((o, j) => (
                <p key={j} className="border-t border-zinc-800 pt-3">
                  Override · {time(o.startAt)} – {time(o.endAt)}: {o.type === 'replace' ? `${o.replacesUserId ? person(o.replacesUserId) : 'Assigned responder'} → ` : `${o.type} `}{person(o.userId)}
                </p>
              ))}
            </CardBody>
          </Card>
        );
      })}
      {setup.policies.map((p) => (
        <Card key={p.name}>
          <CardHeader icon={<Layers />} title={p.name} description={`Escalation policy · ${pluralize(p.repeat, 'repeat')}`} />
          <CardBody className="space-y-2">
            {p.steps.map((step, i) => (
              <p key={i}>{i + 1}. {step.targets.map((t) => 'user' in t ? person(t.user) : `Schedule: ${t.schedule}`).join(' + ')} · wait {pluralize(step.delayMinutes, 'minute')}</p>
            ))}
            {setup.services.filter((s) => s.escalationPolicy === p.name).map((s) => <p key={s.name} className="border-t border-zinc-800 pt-2">New service: {s.name}</p>)}
          </CardBody>
        </Card>
      ))}
    </div>
  );
}

function Success({ created }: { created: ImportedSetup }) {
  const links = [['schedules', created.schedules], ['escalation-policies', created.policies], ['services', created.services]] as const;
  return (
    <Card>
      <CardHeader icon={<Check />} title="On-call setup imported" description="No alerts were sent. Open each resource to compare it with your original setup." />
      <CardBody className="space-y-4 text-sm text-zinc-300">
        {links.map(([path, items]) => items.length > 0 && (
          <div key={path} className="flex flex-wrap items-center gap-3">
            <span className="font-semibold capitalize">{path.replace('-', ' ')}</span>
            {items.map((item) => <Link key={item.id} to={`/${path}/${item.id}`} className="wrap-anywhere text-accent-300 hover:underline">{item.name}</Link>)}
          </div>
        ))}
        <p>Check the next handoff, enable the schedule notices you need, and test each responder’s contact methods before switching your monitors over.</p>
        <ButtonLink to="/schedules">View schedules</ButtonLink>
      </CardBody>
    </Card>
  );
}

function Wizard({ members }: { members: Member[] }) {
  const [params] = useSearchParams();
  const [source, setSource] = useState(sources.find((s) => s.id === params.get('from')) ?? sources[0]!);
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [data, setData] = useState<ReturnType<typeof convertOncall>>();
  const [mapping, setMapping] = useState(new Map<string, string>());
  const [review, setReview] = useState<{ setup: OncallSetup; preview: OncallPreview }>();
  const [created, setCreated] = useState<ImportedSetup>();
  const [error, setError] = useState('');
  const eligible = members.filter((u) => u.kind === 'human' && !u.deactivatedAt && u.role !== 'viewer');
  const onError = (e: unknown) => setError(errorMessage(e));
  const read = useAction(async () => {
    const bytes = files.length ? files.reduce((n, f) => n + f.size, 0) : new Blob([text]).size;
    if (bytes > 5_000_000) throw new Error('Choose up to 5 MB of JSON at a time.');
    const docs = files.length ? await Promise.all(files.map(async (f) => parseJson(await f.text(), f.name))) : [parseJson(text, 'The pasted export')];
    return convertOncall(source.id, docs);
  }, { silent: true, onError, onSuccess: (parsed) => {
    setMapping(matchResponders(parsed.people, eligible));
    setData(parsed);
  } });
  const preview = useAction(async () => {
    const setup = mapResponders(data!.setup, mapping);
    return { setup, preview: await oc.previewImport(source.id, setup) };
  }, { silent: true, onError, onSuccess: setReview });
  const apply = useAction(() => oc.applyImport(source.id, review!.setup, review!.preview.token), {
    silent: true, onError, invalidate: ['schedules', 'policies', 'services', 'oncall', 'overview', OC],
    onSuccess: (result) => {
      setCreated(result);
      setText('');
      setFiles([]);
      setData(undefined);
      setReview(undefined);
    },
  });
  if (created) return <Success created={created} />;
  const busy = read.isPending || preview.isPending || apply.isPending;
  const phase = review ? 2 : data ? 1 : 0;
  const assigned = [...mapping.values()].filter(Boolean);
  const unresolved = data ? data.people.length - assigned.length : 0;
  return (
    <div className="space-y-5">
      <ol className="flex flex-wrap items-center gap-3 text-xs font-medium text-zinc-500 sm:gap-6">
        {['Choose export', 'Match people', 'Review & import'].map((label, i) => (
          <li key={label} aria-current={i === phase ? 'step' : undefined} className="flex items-center gap-2 aria-[current=step]:text-accent-300">
            <span className="grid size-6 place-items-center rounded-full border border-current">{i < phase ? <Check className="size-3.5" /> : i + 1}</span>{label}
          </li>
        ))}
      </ol>
      {!data ? (
        <Card>
          <CardHeader icon={<FileUp />} title="Choose a source" description="Files are read in this browser. Only the reviewed configuration and local member IDs go to your workspace." />
          <CardBody className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {sources.map((s) => (
                <Button key={s.id} aria-pressed={s.id === source.id} className="h-auto min-h-10 whitespace-normal aria-pressed:border-accent-400 aria-pressed:bg-accent-400/10 aria-pressed:text-accent-300" disabled={busy}
                  onClick={() => { setSource(s); setError(''); }}>
                  {s.title}
                </Button>
              ))}
            </div>
            <p className="text-sm leading-relaxed text-zinc-300">{source.help}</p>
            <input ref={fileInput} aria-label="JSON exports" type="file" multiple accept=".json,application/json" className="hidden" onChange={(e) => {
              const selection = Array.from(e.target.files ?? []);
              if (selection.length) { setFiles(selection); setText(''); setError(''); }
              e.target.value = '';
            }} />
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled={busy} icon={<FileUp />} onClick={() => fileInput.current?.click()}>Choose JSON files</Button>
              <span className="min-w-0 text-xs wrap-anywhere text-zinc-400">{files.length ? files.map((f) => f.name).join(', ') : '5 MB total'}</span>
              {files.length > 0 && <Button disabled={busy} size="sm" variant="ghost" onClick={() => setFiles([])}>Remove files</Button>}
            </div>
            {!files.length && (
              <Field label="Or paste JSON" htmlFor="import-json" hint="Do not paste credentials, contact lists or API keys." aside={source.id === 'portable' &&
                <Button size="xs" disabled={busy} onClick={() => { setText(JSON.stringify(example, null, 2)); setError(''); }}>Load example</Button>}>
                <Textarea id="import-json" mono rows={9} spellCheck={false} value={text} disabled={busy} onChange={(e) => { setText(e.target.value); setError(''); }} placeholder="Paste a JSON object or an array of exports" />
              </Field>
            )}
          </CardBody>
        </Card>
      ) : review ? (
        <>
          {data.warnings.map((message) => <p key={message} className="text-sm text-amber-300">{message}</p>)}
          <Review {...review} />
          <p className="text-sm leading-relaxed text-zinc-400">Import creates only new resources. Handoff reports and coverage alerts start off. Nothing is connected to existing monitors, and no pages are sent.</p>
        </>
      ) : (
        <Card>
          <CardHeader icon={<Users />} title="Match responders" description="Only unique email matches are preselected. Invite missing people first, or choose an active responder, admin or owner." />
          <CardBody className="space-y-4">
            {data.people.map((p, i) => (
              <div key={p.key} className="grid min-w-0 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
                <label className="text-sm wrap-anywhere text-zinc-200" htmlFor={`match-${i}`}>
                  {p.name}
                  <span className="block text-xs text-zinc-400">{[p.email, p.key].filter((s, j, a) => s && s !== p.name && a.indexOf(s) === j).join(' · ')}</span>
                </label>
                <Select id={`match-${i}`} disabled={busy} value={mapping.get(p.key)} placeholder="Select a responder"
                  onChange={(e) => { setMapping(new Map(mapping).set(p.key, e.target.value)); setError(''); }}
                  options={eligible.map((u) => ({ value: u.id, label: `${u.name} · ${u.email}` }))} />
              </div>
            ))}
            <p role="status" className="text-sm text-zinc-400">{unresolved ? `${unresolved} still need a match.` : 'All responders matched.'} No accounts or contact methods will be created.</p>
            {new Set(assigned).size !== assigned.length && <p className="text-sm text-amber-300">Several identities point to the same person. Check that the primary and backup are different people.</p>}
          </CardBody>
        </Card>
      )}
      {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 text-sm wrap-anywhere text-rose-300">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {data && <Button disabled={busy} onClick={() => { setError(''); if (review) setReview(undefined); else setData(undefined); }}>Back</Button>}
        {!data ? (
          <Button variant="primary" loading={read.isPending} disabled={!files.length && !text.trim()} icon={<ArrowRight />} onClick={() => { setError(''); read.mutate(); }}>Match responders</Button>
        ) : review ? (
          <Button variant="primary" loading={apply.isPending} icon={<Check />} onClick={() => { setError(''); apply.mutate(); }}>Import setup</Button>
        ) : (
          <Button variant="primary" loading={preview.isPending} disabled={unresolved > 0} icon={<ArrowRight />} onClick={() => { setError(''); preview.mutate(); }}>Preview import</Button>
        )}
      </div>
    </div>
  );
}

function ImportForm() {
  const directory = useDirectory();
  return <QueryState query={directory}>{(members) => <Wizard members={members} />}</QueryState>;
}

export default function OncallImport() {
  useDocumentTitle('Import on-call setup');
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Import on-call setup" back={{ to: '/schedules', label: 'Schedules' }} description="Move rotations, overrides, escalation policies and service links without overwriting existing resources."
        actions={<ButtonLink to="/docs/on-call-import" target="_blank" rel="noopener" icon={<BookOpen />} size="sm">Import guide</ButtonLink>} />
      <RequireRole role="admin" to="import on-call settings"><ImportForm /></RequireRole>
    </div>
  );
}
