import { Camera, CircleAlert, CircleCheck, Send } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { flattenWidgets, isWorkspaceWidgetType, type Dashboard, type VariableValues } from '@shared/dashboards';
import type { GraphSnapshot } from '@shared/dashshare';
import { CopyField } from '../../components/data';
import { Field, FormGrid, MultiSelect, SegmentedControl, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useChannels } from '../../lib/hooks';
import { widgetTitle } from '../dashboards/widgets';
import { dashshareApi, REPORT_KEYS, type SnapshotInput } from './api';

const WHOLE = '';

/** Render a widget (or the dashboard) as an image with the current range and variables, and post it to channels. */
export default function SnapshotDialog({
  open,
  onClose,
  dashboard,
  range,
  values,
  widgetId,
}: {
  open: boolean;
  onClose: () => void;
  dashboard: Dashboard;
  range: { from: number; to: number };
  values: VariableValues;
  widgetId?: string;
}) {
  const [target, setTarget] = useState(widgetId ?? WHOLE);
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [format, setFormat] = useState<'auto' | 'png' | 'svg'>('auto');
  const [result, setResult] = useState<(GraphSnapshot & { fallback: string | null }) | null>(null);
  const channels = useChannels();

  const widgets = useMemo(
    () =>
      flattenWidgets(dashboard.widgets)
        .filter((w) => !isWorkspaceWidgetType(w.type) && w.type !== 'note' && w.type !== 'log_stream' && String(w.type) !== 'group')
        .map((w) => ({ value: w.id, label: widgetTitle(w, values) })),
    [dashboard.widgets, values],
  );
  const channelOptions = useMemo(
    () => (channels.data ?? []).filter((c) => c.enabled).map((c) => ({ value: c.id, label: c.name, hint: c.type })),
    [channels.data],
  );

  const create = useAction((body: SnapshotInput) => dashshareApi.createSnapshot(dashboard.id, body), {
    invalidate: REPORT_KEYS,
    onSuccess: setResult,
  });

  const close = () => {
    onClose();
    setResult(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate({
      ...(target ? { widgetId: target } : {}),
      from: Math.round(range.from),
      to: Math.round(range.to),
      values,
      theme,
      format,
      channelIds,
      message: message.trim(),
    });
  };

  const failed = result?.channels.filter((c) => !c.ok) ?? [];
  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<Camera />}
      title={result ? 'Snapshot ready' : 'Send a snapshot'}
      description={
        result
          ? undefined
          : `An image of the data as it is now (${formatDateTime(range.from)} – ${formatDateTime(range.to)}). Log streams, SQL and plugin widgets are excluded. The image link works for 30 days without signing in.`
      }
      footer={
        result ? (
          <>
            <Button variant="ghost" onClick={() => setResult(null)} className="mr-auto">
              Take another
            </Button>
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" form="snapshot-form" variant="primary" icon={channelIds.length ? <Send /> : <Camera />} loading={create.isPending}>
              {channelIds.length ? 'Take and send' : 'Take snapshot'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div className="flex flex-col gap-3">
          <a href={result.url} target="_blank" rel="noreferrer noopener" className="block overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
            <img src={result.url} alt={result.title} className="max-h-[50vh] w-full object-contain" />
          </a>
          <CopyField value={result.url} />
          {result.fallback && (
            <p className="flex items-start gap-1.5 text-xs text-amber-300">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              {result.fallback}
            </p>
          )}
          {result.channels.length > 0 && (
            <ul className="flex flex-col gap-1 text-xs">
              {result.channels.map((c) => (
                <li key={c.channelId} className="flex items-start gap-1.5">
                  {c.ok ? <CircleCheck className="mt-px size-3.5 shrink-0 text-emerald-400" /> : <CircleAlert className="mt-px size-3.5 shrink-0 text-rose-400" />}
                  <span className="text-zinc-300">{c.name}</span>
                  <span className="text-zinc-500">{c.ok ? 'sent' : c.error}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[11px] text-zinc-500">
            {failed.length ? `${failed.length} of ${pluralize(result.channels.length, 'channel')} failed. ` : ''}The image expires {formatDateTime(result.expiresAt, { year: 'numeric' })}. Find it later under{' '}
            <Link to="/dashboard-sharing?tab=snapshots" onClick={close} className="text-accent-300 hover:text-accent-200 hover:underline">
              Sharing → Snapshots
            </Link>
            .
          </p>
        </div>
      ) : (
        <form id="snapshot-form" onSubmit={submit} className="flex flex-col gap-4">
          <Field label="What to capture">
            <Select value={target} onChange={(e) => setTarget(e.target.value)} options={[{ value: WHOLE, label: 'The whole dashboard' }, ...widgets]} />
          </Field>
          <Field label="Post to channels" hint="Slack, Teams, Discord, webhooks… Empty: just create the image link.">
            <MultiSelect
              options={channelOptions}
              value={channelIds}
              onChange={setChannelIds}
              placeholder={channels.isPending ? 'Loading channels…' : 'Pick channels'}
              emptyText="No notification channels yet"
            />
          </Field>
          <Field label="Message" htmlFor="snapshot-message">
            <Textarea id="snapshot-message" rows={2} maxLength={1000} placeholder="Latency doubled after the 14:05 deploy" value={message} onChange={(e) => setMessage(e.target.value)} />
          </Field>
          <FormGrid cols={2}>
            <Field label="Theme">
              <SegmentedControl<'dark' | 'light'>
                value={theme}
                onChange={setTheme}
                options={[
                  { value: 'dark', label: 'Dark' },
                  { value: 'light', label: 'Light' },
                ]}
              />
            </Field>
            <Field label="Image" hint="Auto: a PNG when a browser is available, else SVG.">
              <SegmentedControl<'auto' | 'png' | 'svg'>
                value={format}
                onChange={setFormat}
                options={[
                  { value: 'auto', label: 'Auto' },
                  { value: 'png', label: 'PNG' },
                  { value: 'svg', label: 'SVG' },
                ]}
              />
            </Field>
          </FormGrid>
        </form>
      )}
    </Modal>
  );
}
