// Apply, pull request and dismiss dialogs for one workload recommendation.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Download, EyeOff, GitPullRequestArrow, Rocket, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { WorkloadRecommendation } from '@shared/optimization';
import { CodeBlock, ErrorState, LoadingState } from '../../components/data';
import { Field, Input, SegmentedControl, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced } from '../../lib/hooks';
import { OPT_KEY, optApi, useOptSettings, usePatch, type ApplyChoice } from './api';
import { downloadText, FileDiff, perMonth } from './parts';

const APPLY_OPTIONS: Array<{ value: ApplyChoice; label: string; hint: string }> = [
  { value: 'patch', label: 'Patch file', hint: 'A strategic merge patch for kubectl patch --patch-file, or to commit next to your manifests.' },
  { value: 'kubectl', label: 'kubectl', hint: 'kubectl set resources commands (plus scale or HPA patches when suggested).' },
  { value: 'helm', label: 'Helm values', hint: 'A values override to merge into the chart values for this workload.' },
  { value: 'manual', label: 'Another way', hint: 'You changed it yourself (GitOps, Terraform, a console). The kubectl form is kept as the record.' },
];

const watchText = (hours: number | undefined) => `Opsvorn then compares OOM kills, CPU throttling, restarts, latency and errors before and after for ${pluralize(hours ?? 24, 'hour')}, and pages on-call if the change regresses.`;

export function ApplyModal({ rec, open, onClose, currency }: { rec: WorkloadRecommendation; open: boolean; onClose: () => void; currency: string }) {
  const navigate = useNavigate();
  const [method, setMethod] = useState<ApplyChoice>('patch');
  const [note, setNote] = useState('');
  const preview = usePatch(rec.id, method === 'manual' ? 'kubectl' : method, open);
  const settings = useOptSettings().data;
  const apply = useAction(() => optApi.apply(rec.id, { method, note: note.trim() || undefined }), {
    invalidate: [[...OPT_KEY]],
    success: 'Change recorded; Opsvorn is watching it',
    onSuccess: (change) => {
      onClose();
      navigate(`/optimization/changes?id=${encodeURIComponent(change.id)}`);
    },
  });
  const hint = APPLY_OPTIONS.find((o) => o.value === method)?.hint;
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Rocket />}
      title={`Apply to ${rec.namespace}/${rec.name}`}
      description="Opsvorn never writes to your cluster. Roll the change out with the output below, then record it here so it can be verified."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Rocket />} loading={apply.isPending} onClick={() => apply.mutate()}>
            Record as applied
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="How are you rolling it out?" hint={hint}>
          <SegmentedControl<ApplyChoice> value={method} onChange={setMethod} options={APPLY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} />
        </Field>
        {preview.data ? (
          <div className="space-y-2">
            <CodeBlock code={preview.data.content} label={preview.data.filename} className="max-h-80 overflow-y-auto" />
            <Button size="xs" variant="subtle" icon={<Download />} onClick={() => downloadText(preview.data.filename, preview.data.content)}>
              Download {preview.data.filename}
            </Button>
          </div>
        ) : preview.error ? (
          <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
        ) : (
          <LoadingState />
        )}
        <Field label="Note" hint="Optional; kept with the change, for example the ticket or rollout window.">
          <Textarea rows={2} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} placeholder="Rolled out with the 14:00 deploy" />
        </Field>
        <p className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs leading-relaxed text-zinc-400">
          {rec.cost.savings > 0.5 ? `Saves about ${perMonth(rec.cost.savings, currency)}. ` : rec.cost.savings < -0.5 ? `Adds about ${perMonth(-rec.cost.savings, currency)}. ` : ''}
          {watchText(settings?.verificationHours)}
        </p>
      </div>
    </Modal>
  );
}

const BRANCH_RE = /^[\w./-]+$/;

export function PullRequestModal({ rec, open, onClose }: { rec: WorkloadRecommendation; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const [branch, setBranch] = useState('');
  const wanted = useDebounced(branch.trim(), 400);
  const validBranch = wanted === '' || BRANCH_RE.test(wanted);
  const settings = useOptSettings().data;
  const preview = useQuery({
    queryKey: [...OPT_KEY, 'pr-preview', rec.id, wanted],
    queryFn: () => optApi.pullRequest(rec.id, { open: false, branch: wanted || undefined }),
    enabled: open && validBranch,
    retry: false,
    placeholderData: keepPreviousData,
  });
  const github = settings?.pullRequest.provider === 'github';
  const submit = useAction(() => optApi.pullRequest(rec.id, { open: true, branch: wanted || undefined }), {
    invalidate: [[...OPT_KEY]],
    success: (r) => (r.pullRequest.url ? `Opened pull request #${r.pullRequest.number}` : 'Draft pull request saved'),
    onSuccess: (r) => {
      onClose();
      if (r.pullRequest.url) window.open(r.pullRequest.url, '_blank', 'noopener');
      if (r.change) navigate(`/optimization/changes?id=${encodeURIComponent(r.change.id)}`);
    },
  });
  const pr = preview.data?.pullRequest;
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<GitPullRequestArrow />}
      title="Pull request"
      description={
        github ? (
          <>
            Opens on GitHub in <span className="font-mono text-zinc-300">{settings?.pullRequest.repo}</span> against{' '}
            <span className="font-mono text-zinc-300">{settings?.pullRequest.baseBranch}</span>. Mark the change applied once it has rolled out.
          </>
        ) : (
          <>
            Saved as a draft you can open yourself: the branch, files and description are kept with the change.{' '}
            <Link to="/optimization/settings" className="text-accent-300 hover:underline" onClick={onClose}>
              Connect GitHub
            </Link>{' '}
            to open it directly.
          </>
        )
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<GitPullRequestArrow />} loading={submit.isPending} disabled={!pr || !validBranch} onClick={() => submit.mutate()}>
            {github ? 'Open pull request' : 'Save draft'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Branch" hint="Leave empty for the suggested name." error={validBranch ? undefined : 'Letters, digits, ".", "_", "-" and "/" only'}>
          <Input mono value={branch} onChange={(e) => setBranch(e.target.value)} placeholder={pr?.branch ?? 'opsvorn/rightsize-…'} />
        </Field>
        {pr ? (
          <>
            <div>
              <div className="text-[11px] font-medium text-zinc-500 uppercase">Title</div>
              <div className="mt-0.5 font-medium text-zinc-100">{pr.title}</div>
            </div>
            {pr.warnings.length > 0 && (
              <ul className="space-y-1 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
                {pr.warnings.map((w) => (
                  <li key={w} className="flex gap-2">
                    <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                    {w}
                  </li>
                ))}
              </ul>
            )}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-zinc-500 uppercase">
                {pluralize(pr.files.length, 'file')} changed{preview.data?.snapshot ? ` · from snapshot ${preview.data.snapshot}` : ''}
              </div>
              {pr.files.map((f) => (
                <FileDiff key={f.path} path={f.path} before={f.before} after={f.after} />
              ))}
            </div>
            <CodeBlock code={pr.body} label="Description (Markdown)" wrap className="max-h-64 overflow-y-auto" />
          </>
        ) : preview.error ? (
          <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
        ) : (
          <LoadingState />
        )}
      </div>
    </Modal>
  );
}

export function DismissModal({ rec, open, onClose }: { rec: WorkloadRecommendation; open: boolean; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const dismiss = useAction(() => optApi.dismiss(rec.id, reason.trim() || undefined), {
    invalidate: [[...OPT_KEY]],
    success: 'Recommendation dismissed',
    onSuccess: () => {
      setReason('');
      onClose();
    },
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<EyeOff />}
      title="Dismiss recommendation"
      description="Hides it from the open list. Later analyses keep it dismissed unless the action changes, for example a downsize turning into an upsize. To leave workloads out entirely, add an exclude policy."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={dismiss.isPending} onClick={() => dismiss.mutate()}>
            Dismiss
          </Button>
        </>
      }
    >
      <Field label="Reason" hint="Optional; shown on the workload.">
        <Textarea rows={3} value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} placeholder="Sized for the Black Friday peak" />
      </Field>
    </Modal>
  );
}
