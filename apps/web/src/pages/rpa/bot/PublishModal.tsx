import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Rocket, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import type { RpaBot } from '@shared/rpa';
import { Field, Textarea } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { ApiError, errorMessage } from '../../../lib/api';
import { toast } from '../../../lib/toast';
import { rpaApi } from '../api';
import { DiffList } from './DiffList';

/** Publishes the saved draft as the next version, after showing what changes and what is wrong. */
export function PublishModal({ bot, open, onClose, onShowStep }: { bot: RpaBot; open: boolean; onClose: () => void; onShowStep: (stepId: string | null) => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const diff = useQuery({
    queryKey: ['rpa', 'bot', bot.id, 'diff', 'published', 'draft', bot.updatedAt],
    queryFn: () => rpaApi.diff(bot.id, 'published', 'draft'),
    enabled: open,
  });
  const errors = bot.issues.filter((i) => i.level === 'error');
  const warnings = bot.issues.filter((i) => i.level === 'warning');
  const nothing = Boolean(bot.publishedVersion && diff.data && diff.data.changes.length === 0);
  const next = (bot.publishedVersion ?? 0) + 1;

  const publish = async () => {
    setBusy(true);
    try {
      const updated = await rpaApi.publish(bot.id, note.trim());
      qc.setQueryData(['rpa', 'bot', bot.id], updated);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(`Published version ${updated.publishedVersion}`, { description: 'New runs use it from now on. Runs already in progress keep their version.' });
      setNote('');
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) toast.info('Nothing to publish', { description: err.message });
      else toast.error('Could not publish', { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const show = (stepId: string | null) => {
    onClose();
    onShowStep(stepId);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Publish version ${next}`}
      description="Schedules, webhooks, alerts, queues and manual runs use the published version. The draft stays editable."
      icon={<Rocket />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Rocket className="size-3.5" />} loading={busy} disabled={errors.length > 0 || nothing || diff.isLoading} onClick={() => void publish()}>
            Publish version {next}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {errors.length > 0 && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-3.5">
            <p className="flex items-center gap-2 text-sm font-medium text-rose-200">
              <CircleAlert className="size-4" />
              Fix {errors.length === 1 ? 'this problem' : `these ${errors.length} problems`} before publishing
            </p>
            <ul className="mt-2 flex flex-col gap-1 pl-6 text-[13px] text-rose-100/90">
              {errors.slice(0, 8).map((e, i) => (
                <li key={i}>
                  <button type="button" className="cursor-pointer text-left hover:underline" onClick={() => show(e.stepId)}>
                    {e.message}
                  </button>
                </li>
              ))}
              {errors.length > 8 && <li className="text-rose-200/70">and {errors.length - 8} more</li>}
            </ul>
          </div>
        )}
        <div>
          <p className="mb-2 text-xs font-medium tracking-wide text-zinc-400 uppercase">
            {bot.publishedVersion ? `Changes since version ${bot.publishedVersion}` : 'First version'}
          </p>
          {diff.isLoading ? (
            <p className="text-sm text-zinc-500">Comparing…</p>
          ) : diff.error ? (
            <p className="text-sm text-rose-300">{errorMessage(diff.error)}</p>
          ) : bot.publishedVersion ? (
            <div className="max-h-64 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              <DiffList changes={diff.data?.changes ?? []} empty={`The draft is the same as version ${bot.publishedVersion}.`} onStep={(id) => show(id)} />
            </div>
          ) : (
            <p className="text-sm text-zinc-400">
              {bot.stepCount} {bot.stepCount === 1 ? 'step' : 'steps'}, {bot.draft.inputs?.length ?? 0} inputs and {bot.draft.outputs?.length ?? 0} outputs.
            </p>
          )}
        </div>
        {warnings.length > 0 && errors.length === 0 && (
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
            <p className="flex items-center gap-2 text-[13px] font-medium text-amber-200">
              <TriangleAlert className="size-3.5" />
              {warnings.length === 1 ? '1 warning' : `${warnings.length} warnings`}, which do not block publishing
            </p>
            <ul className="mt-1.5 flex flex-col gap-0.5 pl-5.5 text-xs text-amber-100/80">
              {warnings.slice(0, 5).map((w, i) => (
                <li key={i}>{w.message}</li>
              ))}
            </ul>
          </div>
        )}
        <Field label="Release note" hint="Shown in the version history. Say what changed and why.">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} placeholder="Handles the new two-step login on the payouts portal" />
        </Field>
      </div>
    </Modal>
  );
}
