// Triage controls shared by the findings list and the finding page: ignore with a reason, assign, override severity.
import { IGNORE_REASON_LABELS, type CodeSeverity } from '@shared/codesec';
import { clsx } from 'clsx';
import { Check, ChevronDown, EyeOff, Gauge, UserRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Field, Input, Textarea } from '../../components/form';
import { Menu, Modal, Popover } from '../../components/overlay';
import { Avatar, Button } from '../../components/ui';
import { useUsers } from '../../lib/hooks';
import type { FindingPatch } from './api';
import { CODE_SEV_META, SEVERITY_DESC } from './util';

export type ManualIgnoreReason = 'false_positive' | 'accepted_risk' | 'used_in_tests' | 'revoked';
type IgnorePatch = NonNullable<FindingPatch['ignore']>;

const REASONS: Array<{ value: ManualIgnoreReason; hint: string; secretOnly?: boolean }> = [
  { value: 'false_positive', hint: 'The rule is wrong here. The finding stays closed on every branch and in later scans.' },
  { value: 'accepted_risk', hint: 'The risk is known and accepted. Set a date to review it again.' },
  { value: 'used_in_tests', hint: 'Test-only code or fixture data that never ships.' },
  { value: 'revoked', hint: 'The credential was rotated. Every location of the same secret is closed.', secretOnly: true },
];

const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

/** Ignore one or more findings with a reason, an optional comment and an optional expiry. */
export function IgnoreModal({
  open,
  onClose,
  count,
  secrets,
  loading,
  onSubmit,
  initialReason,
}: {
  open: boolean;
  onClose: () => void;
  count: number;
  /** Offer "Secret revoked" (any of the findings is a secret). */
  secrets: boolean;
  loading?: boolean;
  onSubmit: (ignore: IgnorePatch) => void;
  initialReason?: ManualIgnoreReason;
}) {
  const [reason, setReason] = useState<ManualIgnoreReason>(initialReason ?? 'false_positive');
  const [comment, setComment] = useState('');
  const [until, setUntil] = useState('');
  const options = REASONS.filter((r) => secrets || !r.secretOnly);
  const submit = () =>
    onSubmit({
      reason,
      comment: comment.trim() || null,
      until: until ? new Date(`${until}T23:59:59`).toISOString() : null,
    });
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<EyeOff />}
      title={count === 1 ? 'Ignore finding' : `Ignore ${count} findings`}
      description="Ignored findings leave the open counts, SLAs and the CI gate. The decision follows the finding to every branch."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={loading} onClick={submit}>
            {count === 1 ? 'Ignore finding' : `Ignore ${count} findings`}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-zinc-300">Reason</legend>
          <div className="space-y-1.5">
            {options.map((r) => (
              <label
                key={r.value}
                className={clsx(
                  'flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors',
                  reason === r.value ? 'border-accent-500/50 bg-accent-500/[0.07]' : 'border-zinc-800 hover:border-zinc-700',
                )}
              >
                <input
                  type="radio"
                  name="ignore-reason"
                  value={r.value}
                  checked={reason === r.value}
                  onChange={() => setReason(r.value)}
                  className="mt-0.5 accent-[var(--color-accent-500)]"
                />
                <span>
                  <span className="block text-[13px] text-zinc-100">{IGNORE_REASON_LABELS[r.value]}</span>
                  <span className="block text-xs text-zinc-500">{r.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Comment" htmlFor="ignore-comment" hint="Shown on the finding and in its history. Secrets pasted here are redacted.">
          <Textarea id="ignore-comment" rows={3} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Why is this safe?" />
        </Field>
        <Field label="Ignore until" htmlFor="ignore-until" hint="Optional. The finding reopens on this date if the code is still there.">
          <Input id="ignore-until" type="date" min={tomorrow()} value={until} onChange={(e) => setUntil(e.target.value)} className="w-48" />
        </Field>
      </form>
    </Modal>
  );
}

/** Pick an assignee (or none). */
export function AssignPopover({
  value,
  onChange,
  disabled,
  size = 'sm',
  label,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  disabled?: boolean;
  size?: 'xs' | 'sm';
  label?: string;
}) {
  const users = useUsers();
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const all = [...(users.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    return needle ? all.filter((u) => u.name.toLowerCase().includes(needle) || u.email.toLowerCase().includes(needle)) : all;
  }, [users.data, q]);
  const current = users.data?.find((u) => u.id === value);
  return (
    <Popover
      align="left"
      width="w-64"
      className="p-1.5"
      trigger={({ toggle, open }) => (
        <Button size={size} variant="secondary" icon={current ? undefined : <UserRound />} disabled={disabled} onClick={toggle} aria-expanded={open} aria-haspopup="dialog">
          {current && <Avatar name={current.name} size="xs" />}
          {label ?? (current ? current.name : 'Assign')}
          <ChevronDown className="text-zinc-500" />
        </Button>
      )}
    >
      {(close) => (
        <div>
          <Input inputSize="sm" autoFocus placeholder="Find a person…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a person" />
          <ul className="mt-1.5 max-h-64 overflow-y-auto" role="listbox" aria-label="Assignee">
            <li>
              <button
                type="button"
                role="option"
                aria-selected={value === null}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                onClick={() => {
                  close();
                  onChange(null);
                }}
              >
                <UserRound className="size-4 text-zinc-600" />
                <span className="flex-1">Unassigned</span>
                {value === null && <Check className="size-3.5 text-accent-300" />}
              </button>
            </li>
            {list.map((u) => (
              <li key={u.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={value === u.id}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-200 hover:bg-zinc-800"
                  onClick={() => {
                    close();
                    onChange(u.id);
                  }}
                >
                  <Avatar name={u.name} size="xs" />
                  <span className="min-w-0 flex-1 truncate">{u.name}</span>
                  {value === u.id && <Check className="size-3.5 text-accent-300" />}
                </button>
              </li>
            ))}
            {users.data && !list.length && <li className="px-2 py-3 text-center text-xs text-zinc-500">Nobody matches</li>}
          </ul>
        </div>
      )}
    </Popover>
  );
}

/** Override the severity (or return to the rule's). */
export function SeverityMenu({
  value,
  manual,
  onChange,
  disabled,
  size = 'sm',
}: {
  value?: CodeSeverity;
  /** The current severity was set by hand. */
  manual?: boolean;
  onChange: (s: CodeSeverity | null) => void;
  disabled?: boolean;
  size?: 'xs' | 'sm';
}) {
  return (
    <Menu
      align="left"
      width="w-56"
      trigger={({ toggle, open }) => (
        <Button size={size} variant="secondary" icon={<Gauge />} disabled={disabled} onClick={toggle} aria-expanded={open} aria-haspopup="menu">
          Severity
          <ChevronDown className="text-zinc-500" />
        </Button>
      )}
      items={[
        ...SEVERITY_DESC.map((s) => ({
          label: CODE_SEV_META[s].label,
          icon: <span className={clsx('size-2 rounded-full', CODE_SEV_META[s].bar)} />,
          hint: value === s ? (manual ? 'manual' : 'current') : undefined,
          onClick: () => onChange(s),
        })),
        'divider' as const,
        { label: 'Use the rule severity', onClick: () => onChange(null), disabled: manual === false },
      ]}
    />
  );
}
