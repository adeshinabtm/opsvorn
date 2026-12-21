import { CircleAlert, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Field, Input, Textarea } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { Markdown } from '../../dashboards/markdown';

export interface AskOptions {
  title: string;
  message?: string;
  /** The user must type this exactly. */
  typeToConfirm?: string;
  /** Asks for approval instead of running: shows who approves and a reason box. */
  approval?: { approvers: string } | null;
  danger?: boolean;
  confirmLabel?: string;
  /** Shown when a previous attempt was refused (e.g. the server wanted a different typed value). */
  notice?: string;
}

export interface AskAnswer {
  typed?: string;
  reason?: string;
}

export interface PendingAsk extends AskOptions {
  resolve: (answer: AskAnswer | null) => void;
}

/** The confirmation or approval request for one action run, rendered by the app view. */
export function RunDialog({ pending, onSettle }: { pending: PendingAsk | null; onSettle: (answer: AskAnswer | null) => void }) {
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  useEffect(() => {
    setTyped('');
    setReason('');
  }, [pending]);
  if (!pending) return null;
  const needsText = Boolean(pending.typeToConfirm);
  const ready = !needsText || typed === pending.typeToConfirm;
  const submit = () => ready && onSettle({ typed: needsText ? typed : undefined, reason: reason.trim() || undefined });
  return (
    <Modal
      open
      onClose={() => onSettle(null)}
      title={pending.title}
      icon={pending.approval ? <ShieldCheck /> : <CircleAlert />}
      footer={
        <>
          <Button variant="ghost" onClick={() => onSettle(null)}>
            Cancel
          </Button>
          <Button variant={pending.danger && !pending.approval ? 'danger' : 'primary'} disabled={!ready} onClick={submit}>
            {pending.confirmLabel ?? (pending.approval ? 'Request approval' : 'Run')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {pending.notice && <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">{pending.notice}</p>}
        {pending.message && <Markdown text={pending.message} className="text-sm text-zinc-300" />}
        {pending.approval && (
          <p className="text-xs leading-relaxed text-zinc-400">
            This action needs approval from {pending.approval.approvers}. It runs as soon as someone approves it, with the values shown to them.
          </p>
        )}
        {needsText && (
          <Field label={<>Type <span className="font-mono text-zinc-100">{pending.typeToConfirm}</span> to confirm</>}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} mono autoComplete="off" data-autofocus />
          </Field>
        )}
        {pending.approval && (
          <Field label="Reason" hint="Approvers see this with the request">
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="Why this needs to happen now" maxLength={2000} />
          </Field>
        )}
      </form>
    </Modal>
  );
}
