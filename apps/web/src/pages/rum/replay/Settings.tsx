// Session replay settings (admins): per application, whether recordings are accepted, the largest
// share of sessions recorded and the weakest privacy level stored; plus how to turn recording on
// in the RUM SDK.
import { REPLAY_PRIVACY_LABELS, REPLAY_PRIVACY_LEVELS, type ReplayPrivacy, type ReplaySettings } from '@shared/replay';
import { clsx } from 'clsx';
import { Clapperboard, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { CodeBlock, QueryState } from '../../../components/data';
import { NumberInput, Select, Toggle } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { formatBytes, formatNumber, pluralize } from '../../../lib/format';
import { useAction } from '../../../lib/hooks';
import { replayApi, useReplaySettings } from './api';

const SNIPPET = `OpsvornRum.init({
  // ...your existing options
  sessionReplaySampleRate: 20,             // % of RUM sessions to record
  defaultPrivacyLevel: 'mask-user-input',  // 'allow' | 'mask-user-input' | 'mask'
});

// Or record only after consent / on demand:
//   init({ ..., sessionReplaySampleRate: 100,
//          startSessionReplayRecordingManually: true });
//   OpsvornRum.startSessionReplayRecording();
//
// Per element: data-opsvorn-privacy="allow | mask-user-input | mask | hide"`;

export function ReplaySettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const settings = useReplaySettings(open);
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Clapperboard />}
      title="Session replay settings"
      description="Limits the server applies to recordings from each application. Pages only record once the SDK asks for it (below)."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <QueryState query={settings}>
        {(data) => (
          <div className="flex flex-col gap-4">
            {data.apps.length === 0 && <p className="text-sm text-zinc-400">No RUM applications yet.</p>}
            {data.apps.map((a) => (
              <AppSettings key={a.appId} s={a} />
            ))}
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <h3 className="text-[13px] font-medium text-zinc-200">Turn on recording in the SDK</h3>
                <span className="text-[11px] text-zinc-500">
                  Recorder v{data.recorder.version} · {formatBytes(data.recorder.bytes)}, loaded only for recorded sessions
                </span>
              </div>
              <CodeBlock code={SNIPPET} />
            </div>
          </div>
        )}
      </QueryState>
    </Modal>
  );
}

function AppSettings({ s }: { s: ReplaySettings }) {
  const admin = useCan('admin');
  const [enabled, setEnabled] = useState(s.enabled);
  const [rate, setRate] = useState<number | null>(s.sampleRate);
  const [privacy, setPrivacy] = useState<ReplayPrivacy>(s.minPrivacy);
  const dirty = enabled !== s.enabled || rate !== s.sampleRate || privacy !== s.minPrivacy;
  const save = useAction(() => replayApi.updateSettings(s.appId, { enabled, sampleRate: rate ?? 0, minPrivacy: privacy }), {
    invalidate: [['replay', 'settings']],
    success: `Saved replay settings for ${s.appName}`,
  });
  return (
    <section className={clsx('rounded-lg border p-3.5', enabled ? 'border-zinc-800 bg-zinc-900/40' : 'border-zinc-800/60 bg-zinc-950/40')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-medium text-zinc-100">{s.appName}</h3>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            {formatNumber(s.usage.sessions)} recorded sessions · {pluralize(s.usage.segments, 'segment')} · {formatBytes(s.usage.bytes)} stored (30 days)
          </p>
        </div>
        <Toggle checked={enabled} onChange={setEnabled} disabled={!admin} label={<span className="text-xs text-zinc-300">Accept recordings</span>} size="sm" />
      </div>
      <div className={clsx('mt-3 grid gap-3 sm:grid-cols-[160px_1fr]', !enabled && 'opacity-50')}>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-zinc-400">Max sessions recorded</span>
          <NumberInput value={rate} onChange={setRate} min={0} max={100} step={1} suffix="%" disabled={!admin || !enabled} inputSize="sm" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="flex items-center gap-1 text-[11px] font-medium text-zinc-400">
            <ShieldCheck className="size-3 text-emerald-400" /> Minimum privacy
          </span>
          <Select
            inputSize="sm"
            value={privacy}
            disabled={!admin || !enabled}
            onChange={(e) => setPrivacy(e.target.value as ReplayPrivacy)}
            options={REPLAY_PRIVACY_LEVELS.map((p) => ({ value: p, label: REPLAY_PRIVACY_LABELS[p].label }))}
          />
        </label>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
        {REPLAY_PRIVACY_LABELS[privacy].description} Segments recorded with a weaker level are masked to this level when they arrive.
      </p>
      {admin && dirty && (
        <div className="mt-3 flex justify-end gap-2">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setEnabled(s.enabled);
              setRate(s.sampleRate);
              setPrivacy(s.minPrivacy);
            }}
          >
            Reset
          </Button>
          <Button size="xs" variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </div>
      )}
    </section>
  );
}
