import { clsx } from 'clsx';
import { ArrowLeft, BellRing, BookOpen, CheckCircle2, Send, XCircle } from 'lucide-react';
import { useRef, useState } from 'react';
import { Field, Input, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, ExternalA } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { formatMs } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import type { Channel } from '../../lib/types';
import { CatalogPicker } from './CatalogPicker';
import { ChannelIcon } from './ChannelIcon';
import { ConfigForm, missingField, type FormProblem } from './ConfigForm';
import { notifyApi, type Catalog, type CatalogChannel, type CheckResult, type Config } from './notifyApi';
import { PreviewPane } from './PreviewPane';

export const defaultName = (entry: CatalogChannel) => entry.label.replace(/\s*\(.*\)\s*$/, '');

function TestResult({ result }: { result: CheckResult }) {
  return result.ok ? (
    <span className="flex items-center gap-1 text-xs text-emerald-300" role="status">
      <CheckCircle2 className="size-3.5" /> Delivered{result.latencyMs !== undefined && ` in ${formatMs(result.latencyMs)}`}
    </span>
  ) : (
    <span className="flex min-w-0 items-center gap-1 text-xs text-rose-300" role="status" title={result.error}>
      <XCircle className="size-3.5 shrink-0" />
      <span className="max-w-[22rem] truncate">{result.error ?? 'Test failed'}</span>
    </span>
  );
}

/** Add or edit a channel: pick a type, configure it with a live preview, test, save. */
export function ChannelEditor({ catalog, channel, initialType, onClose }: { catalog: Catalog; channel?: Channel; initialType?: string; onClose: () => void }) {
  const find = (type?: string) => catalog.channels.find((c) => c.type === type) ?? null;
  const [entry, setEntry] = useState<CatalogChannel | null>(() => find(channel?.type ?? initialType));
  const [name, setName] = useState(() => channel?.name ?? (entry ? defaultName(entry) : ''));
  const [config, setConfig] = useState<Config>(() => channel?.config ?? { ...(entry?.defaults ?? {}) });
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [tested, setTested] = useState<CheckResult | null>(null);
  const touched = useRef(new Set<string>());
  const seq = useRef(0);

  const pick = (c: CatalogChannel) => {
    setEntry(c);
    if (!name.trim() || (entry && name === defaultName(entry))) setName(defaultName(c));
    setConfig({ ...(c.defaults ?? {}) });
    setProblem(null);
    setSubmitted(false);
    setTested(null);
    touched.current.clear();
  };

  const change = (next: Config) => {
    for (const k of new Set([...Object.keys(next), ...Object.keys(config)])) if (next[k] !== config[k]) touched.current.add(k);
    setConfig(next);
    setTested(null);
    if (problem?.field && next[problem.field] !== config[problem.field]) setProblem(null);
  };

  /** Server-side validation; field errors for untouched fields wait until the user saves or tests. */
  const validate = async (force = false): Promise<boolean> => {
    if (!entry) return false;
    const id = ++seq.current;
    try {
      const r = await notifyApi.validate({ type: entry.type, config, channelId: channel?.id });
      if (id !== seq.current) return r.ok;
      if (r.ok) setProblem(null);
      else if (force || submitted || !r.field || touched.current.has(r.field)) setProblem({ field: r.field, error: r.error ?? 'Invalid configuration' });
      else setProblem(null);
      return r.ok;
    } catch (err) {
      if (id === seq.current) setProblem({ error: errorMessage(err) });
      return false;
    }
  };

  const save = useAction(
    (): Promise<Channel> =>
      channel ? api.updateChannel(channel.id, { name: name.trim(), config, enabled }) : api.createChannel({ name: name.trim(), type: entry!.type, config, enabled }),
    {
      invalidate: ['channels', 'policies', 'policy', ['notify', 'health'], ['notify', 'deliveries']],
      success: channel ? 'Channel saved' : 'Channel created',
      onSuccess: onClose,
    },
  );

  const test = useAction(() => notifyApi.test({ type: entry!.type, config, channelId: channel?.id }), {
    silent: true,
    invalidate: channel ? [['notify', 'health'], ['notify', 'deliveries']] : [],
    onSuccess: (r) => {
      setTested(r);
      if (!r.ok && r.field) setProblem({ field: r.field, error: r.error ?? 'Invalid configuration' });
    },
    onError: (err) => setTested({ ok: false, error: errorMessage(err) }),
  });

  const precheck = (): boolean => {
    if (!entry) return false;
    const missing = missingField(entry.fields, config);
    if (missing) setProblem(missing);
    return !missing;
  };

  const submit = async () => {
    setSubmitted(true);
    if (!entry || !name.trim() || !precheck()) return;
    setChecking(true);
    const ok = await validate(true).finally(() => setChecking(false));
    if (ok) save.mutate();
  };

  if (!entry)
    return (
      <Modal open onClose={onClose} size="full" icon={<BellRing />} title="Add notification channel" description="Pick where Opsvorn should send alerts and notices.">
        <CatalogPicker catalog={catalog} onPick={pick} />
      </Modal>
    );

  return (
    <Modal
      open
      onClose={onClose}
      size="full"
      icon={<ChannelIcon type={entry.type} label={entry.label} category={entry.category} size="sm" />}
      title={channel ? `Edit ${channel.name}` : `New ${entry.label} channel`}
      description={entry.description}
      footer={
        <>
          {!channel && (
            <Button variant="ghost" icon={<ArrowLeft />} onClick={() => setEntry(null)}>
              Back
            </Button>
          )}
          <Button
            variant="secondary"
            icon={<Send />}
            loading={test.isPending}
            onClick={() => precheck() && test.mutate()}
            title={channel ? 'Sends a test message using this form, with the saved secrets' : 'Sends a test message using this form; nothing is saved'}
          >
            Send test
          </Button>
          <span className="mr-auto min-w-0">{tested && !test.isPending && <TestResult result={tested} />}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={checking || save.isPending} onClick={() => void submit()}>
            {channel ? 'Save' : 'Create channel'}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,27rem)]">
        <form
          className="flex min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field
            label="Name"
            required
            htmlFor="ch-name"
            error={submitted && !name.trim() ? 'Name is required' : undefined}
            hint="Shown when picking channels on monitors and escalation policies."
            aside={
              entry.docsUrl ? (
                <ExternalA href={entry.docsUrl} className="inline-flex items-center gap-1 text-[11px] text-accent-300 hover:text-accent-200">
                  <BookOpen className="size-3" /> Setup guide
                </ExternalA>
              ) : undefined
            }
          >
            <Input id="ch-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="#ops-alerts" maxLength={200} />
          </Field>
          <div className={clsx('rounded-xl border bg-zinc-950/40 p-4', problem && !problem.field ? 'border-rose-500/40' : 'border-zinc-800')}>
            <ConfigForm
              key={entry.type}
              entry={entry}
              value={config}
              onChange={change}
              editing={Boolean(channel)}
              problem={problem}
              onValidate={() => void validate()}
              variables={catalog.variables}
            />
            {problem && (!problem.field || !entry.fields.some((f) => f.key === problem.field)) && <p className="mt-3 text-xs text-rose-300">{problem.error}</p>}
          </div>
          <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Disabled channels are skipped when notifying." />
          <button type="submit" hidden />
        </form>
        <aside className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          <PreviewPane entry={entry} config={config} channelId={channel?.id} catalog={catalog} />
        </aside>
      </div>
    </Modal>
  );
}
