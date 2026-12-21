// Profile → Security: two-factor authentication, recovery codes and the browsers signed in as you.
import { clsx } from 'clsx';
import { KeyRound, LogOut, Monitor, ShieldCheck, ShieldOff, ShieldPlus, Smartphone, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { authApi, describeUserAgent, useMe, useMfaStatus, useMySessions, type MfaEnrollment, type SessionInfo } from './api';
import { CodeInput, EnrollmentSteps, RecoveryCodes } from './mfa';

export { ShieldCheck as SecurityTabIcon };

const MFA_KEYS = [['auth-mfa'], ['auth-me'], ['auth-sessions']];

// ------------------------------------------------------------------ two-factor

function EnrollModal({ open, account, onClose }: { open: boolean; account: string; onClose: () => void }) {
  const [enrollment, setEnrollment] = useState<MfaEnrollment | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const start = useAction(() => authApi.enrollMfa(), { silent: true, onSuccess: (e) => setEnrollment(e), onError: (err) => setError(errorMessage(err)) });
  const activate = useAction((code: string) => authApi.activateMfa(code), {
    invalidate: MFA_KEYS,
    silent: true,
    onSuccess: (r) => {
      setCodes(r.recoveryCodes);
      toast.success('Two-factor authentication is on');
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const { mutate: begin, isIdle } = start;
  useEffect(() => {
    if (open && isIdle) begin();
  }, [open, isIdle, begin]);

  const close = () => {
    // An unfinished enrollment is dropped so the account doesn't stay half set up.
    if (enrollment && !codes) void authApi.disableMfa().catch(() => undefined);
    setEnrollment(null);
    setCodes(null);
    setError(null);
    start.reset();
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={close}
      dismissable={!codes}
      icon={codes ? <KeyRound /> : <ShieldPlus />}
      title={codes ? 'Save your recovery codes' : 'Turn on two-factor authentication'}
      description={codes ? 'If you lose your phone, each code signs you in once. This is the only time they are shown.' : 'You’ll enter a code from your phone after your password each time you sign in.'}
      footer={
        codes ? (
          <Button variant="primary" onClick={close}>
            I’ve saved them
          </Button>
        ) : undefined
      }
    >
      {codes ? (
        <RecoveryCodes codes={codes} account={account} />
      ) : enrollment ? (
        <EnrollmentSteps
          enrollment={enrollment}
          layout="side"
          busy={activate.isPending}
          error={error}
          onActivate={(code) => {
            setError(null);
            activate.mutate(code);
          }}
        />
      ) : start.isError ? (
        <ErrorState error={error ?? 'Could not start enrollment'} onRetry={() => (setError(null), start.reset())} />
      ) : (
        <LoadingState label="Preparing your secret key…" />
      )}
    </Modal>
  );
}

/** Asks for a current code before regenerating recovery codes or turning two-factor off. */
function ConfirmCodeModal({
  mode,
  account,
  onClose,
}: {
  mode: 'regenerate' | 'disable' | null;
  account: string;
  onClose: () => void;
}) {
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const run = useAction(
    (value: string) => (mode === 'disable' ? authApi.disableMfa(value).then(() => null) : authApi.regenerateRecoveryCodes(value).then((r) => r.recoveryCodes)),
    {
      invalidate: MFA_KEYS,
      silent: true,
      onSuccess: (result) => {
        if (mode === 'disable') {
          toast.success('Two-factor authentication is off');
          close();
        } else setCodes(result);
      },
      onError: (err) => {
        setError(errorMessage(err));
        setCode('');
      },
    },
  );
  const close = () => {
    setCode('');
    setRecovery(false);
    setError(null);
    setCodes(null);
    onClose();
  };
  const submit = (value = code) => {
    if (!value.trim() || run.isPending) return;
    setError(null);
    run.mutate(value.trim());
  };

  if (codes)
    return (
      <Modal
        open
        onClose={close}
        dismissable={false}
        icon={<KeyRound />}
        title="Your new recovery codes"
        description="Your old codes no longer work. Save these somewhere safe; this is the only time they are shown."
        footer={
          <Button variant="primary" onClick={close}>
            I’ve saved them
          </Button>
        }
      >
        <RecoveryCodes codes={codes} account={account} />
      </Modal>
    );

  return (
    <Modal
      open={mode !== null}
      onClose={close}
      size="sm"
      icon={mode === 'disable' ? <ShieldOff /> : <KeyRound />}
      title={mode === 'disable' ? 'Turn off two-factor authentication?' : 'Generate new recovery codes?'}
      description={
        mode === 'disable'
          ? 'Anyone with your password could then sign in as you. Confirm with a code to continue.'
          : 'Your current recovery codes stop working. Confirm with a code to continue.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant={mode === 'disable' ? 'danger' : 'primary'} loading={run.isPending} disabled={recovery ? !code.trim() : code.length !== 6} onClick={() => submit()}>
            {mode === 'disable' ? 'Turn off' : 'Generate codes'}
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
        {recovery ? (
          <Field label="Recovery code" htmlFor="confirm-recovery">
            <Input id="confirm-recovery" autoFocus mono autoComplete="off" spellCheck={false} placeholder="xxxx-xxxx" value={code} onChange={(e) => setCode(e.target.value)} maxLength={64} />
          </Field>
        ) : (
          <Field label="Code from your authenticator app" htmlFor="confirm-code">
            <CodeInput id="confirm-code" size="md" autoFocus value={code} onChange={setCode} invalid={Boolean(error)} />
          </Field>
        )}
        {error && <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{error}</div>}
        <button
          type="button"
          className="cursor-pointer self-start text-xs text-zinc-500 hover:text-zinc-200"
          onClick={() => {
            setRecovery(!recovery);
            setCode('');
            setError(null);
          }}
        >
          {recovery ? 'Use your authenticator app instead' : 'Use a recovery code instead'}
        </button>
      </form>
    </Modal>
  );
}

function Row({ icon, title, detail, actions }: { icon: ReactNode; title: ReactNode; detail?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800/70 text-zinc-400 [&_svg]:size-4">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-zinc-100">{title}</div>
        {detail && <div className="mt-0.5 text-xs text-zinc-500">{detail}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

function TwoFactorCard() {
  const me = useMe();
  const mfa = useMfaStatus();
  const [enrolling, setEnrolling] = useState(false);
  const [confirm, setConfirm] = useState<'regenerate' | 'disable' | null>(null);
  const account = me.data?.email ?? '';

  const status = mfa.data;
  const ssoOnly = me.data ? !me.data.hasPassword : false;

  return (
    <SectionCard
      title="Two-factor authentication"
      icon={<ShieldCheck />}
      description="A code from your phone after your password, so a leaked password isn’t enough."
      actions={
        status?.enabled ? (
          <Badge tone="emerald" icon={<ShieldCheck />}>
            On
          </Badge>
        ) : status?.required && !ssoOnly ? (
          <Badge tone="amber">Required</Badge>
        ) : status ? (
          <Badge tone="neutral">Off</Badge>
        ) : undefined
      }
      bodyClassName="p-0"
    >
      {mfa.isLoading || me.isLoading ? (
        <LoadingState className="py-10" />
      ) : mfa.error ? (
        <ErrorState error={mfa.error} onRetry={() => void mfa.refetch()} />
      ) : !status ? null : ssoOnly && !status.enabled ? (
        <EmptyState
          compact
          icon={<ShieldCheck />}
          title="Your identity provider handles this"
          description="You sign in with single sign-on, so the second step happens there. Opsvorn records whether it did on each session below."
        />
      ) : status.enabled ? (
        <div className="divide-y divide-zinc-800/70">
          <Row icon={<Smartphone />} title="Authenticator app" detail={status.enabledAt ? `Added ${formatDate(status.enabledAt)}` : undefined} />
          <Row
            icon={<KeyRound />}
            title={
              <span className="flex items-center gap-2">
                Recovery codes
                {status.recoveryCodesLeft <= 3 && <Badge tone={status.recoveryCodesLeft ? 'amber' : 'rose'}>{status.recoveryCodesLeft ? 'Running low' : 'None left'}</Badge>}
              </span>
            }
            detail={
              <>
                {status.recoveryCodesLeft} of 10 left
                {status.recoveryGeneratedAt && <> · made {formatDate(status.recoveryGeneratedAt)}</>}
              </>
            }
            actions={
              <Button size="sm" onClick={() => setConfirm('regenerate')}>
                Generate new codes
              </Button>
            }
          />
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs text-zinc-500">{status.required ? 'Your organization requires two-factor, so it can’t be turned off.' : 'Turning it off makes your password the only thing protecting your account.'}</span>
            <Button size="sm" variant="ghost" icon={<ShieldOff />} disabled={status.required} onClick={() => setConfirm('disable')} className="shrink-0 text-rose-300 hover:text-rose-200">
              Turn off
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4 p-4">
          {status.required && (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              Your organization requires two-factor authentication. You’ll be asked to set it up the next time you sign in with your password.
            </div>
          )}
          <ul className="flex flex-col gap-1.5 text-xs text-zinc-400">
            <li>• Works with 1Password, Google Authenticator, Authy, Microsoft Authenticator and others.</li>
            <li>• You also get 10 single-use recovery codes in case you lose your phone.</li>
          </ul>
          <div>
            <Button variant="primary" icon={<ShieldPlus />} onClick={() => setEnrolling(true)}>
              Turn on two-factor
            </Button>
          </div>
        </div>
      )}
      <EnrollModal open={enrolling} account={account} onClose={() => setEnrolling(false)} />
      <ConfirmCodeModal mode={confirm} account={account} onClose={() => setConfirm(null)} />
    </SectionCard>
  );
}

// ------------------------------------------------------------------ sessions

const methodLabel = (s: SessionInfo) =>
  s.method === 'sso' ? `Single sign-on${s.providerName ? ` · ${s.providerName}` : ''}` : s.method === 'setup' ? 'First-run setup' : 'Password';

function SessionRow({ s, onRevoke, revoking }: { s: SessionInfo; onRevoke: () => void; revoking: boolean }) {
  const mobile = /iPhone|iPad|Android/.test(s.userAgent ?? '');
  return (
    <div className={clsx('flex items-start gap-3 px-4 py-3', s.current && 'bg-accent-500/[0.04]')}>
      <span className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4', s.current ? 'bg-accent-500/15 text-accent-300' : 'bg-zinc-800/70 text-zinc-400')}>
        {mobile ? <Smartphone /> : <Monitor />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-zinc-100">
          {describeUserAgent(s.userAgent)}
          {s.current && <Badge tone="accent">This browser</Badge>}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-500">
          <span>{methodLabel(s)}</span>
          {s.mfa && (
            <span className="inline-flex items-center gap-1 text-emerald-400/90">
              <ShieldCheck className="size-3" /> 2FA
            </span>
          )}
          {s.ip && <span className="font-mono text-[11px]">{s.ip}</span>}
        </div>
        <div className="mt-0.5 text-[11px] text-zinc-600">
          Signed in <RelativeTime value={s.createdAt} /> · active <RelativeTime value={s.lastSeenAt} /> · expires <RelativeTime value={s.expiresAt} />
        </div>
      </div>
      {!s.current && (
        <IconButton label="Sign out this session" onClick={onRevoke} disabled={revoking}>
          <X />
        </IconButton>
      )}
    </div>
  );
}

function SessionsCard() {
  const sessions = useMySessions();
  const list = sessions.data ?? [];
  const others = list.filter((s) => !s.current).length;
  const revokeOne = useAction((id: string) => authApi.revokeSession(id), { invalidate: [['auth-sessions']], success: 'Signed out that session' });
  const revokeOthers = useAction(() => authApi.revokeOtherSessions(), {
    invalidate: [['auth-sessions']],
    success: (r) => `Signed out ${pluralize(r.revoked, 'other session')}`,
  });

  return (
    <SectionCard
      title="Where you’re signed in"
      icon={<Monitor />}
      description="Sign out anything you don’t recognize, then change your password."
      bodyClassName="p-0"
      actions={
        others > 0 ? (
          <Button
            size="sm"
            icon={<LogOut />}
            loading={revokeOthers.isPending}
            onClick={async () => {
              if (await confirmDialog({ title: 'Sign out everywhere else?', message: `This signs you out of ${pluralize(others, 'other session')}. This browser stays signed in.`, confirmLabel: 'Sign out others', danger: true }))
                revokeOthers.mutate();
            }}
          >
            Sign out others
          </Button>
        ) : undefined
      }
    >
      {sessions.isLoading ? (
        <LoadingState className="py-10" />
      ) : sessions.error ? (
        <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
      ) : (
        <div className="divide-y divide-zinc-800/70">
          {list.map((s) => (
            <SessionRow key={s.id} s={s} revoking={revokeOne.isPending && revokeOne.variables === s.id} onRevoke={() => revokeOne.mutate(s.id)} />
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function SecurityTab() {
  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      <TwoFactorCard />
      <SessionsCard />
    </div>
  );
}
