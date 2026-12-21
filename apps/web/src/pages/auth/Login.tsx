// Sign-in: single sign-on buttons, email and password, then a two-factor code (or enrollment when the
// organization requires it). AuthLayout is shared with the first-run setup page.
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, KeyRound, Lock, Mail, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api';
import { SESSION_KEY, useSession } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Field, Input } from '../../components/form';
import { LoadingState } from '../../components/data';
import { Wordmark } from '../../components/Logo';
import { ThemeSwitcher } from '../../components/ThemeSwitcher';
import { Button, ButtonLink, buttonClass } from '../../components/ui';
import { authApi, ssoStartUrl, type AuthStatusEx, type MfaEnrollment } from './api';
import { CodeInput, EnrollmentSteps, RecoveryCodes } from './mfa';
import { PresetMark } from './PresetMark';

export function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="relative isolate flex min-h-full flex-col items-center overflow-hidden px-4 py-5 sm:px-8 sm:py-7">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
        <div className="absolute -top-72 left-1/2 h-[620px] w-[920px] -translate-x-1/2 rounded-full bg-orange-500/10 blur-[120px]" />
        <div className="absolute -bottom-80 left-1/3 size-[620px] rounded-full bg-rose-500/5 blur-[120px]" />
        <div
          className="absolute inset-0 opacity-[0.09]"
          style={{
            backgroundImage: 'radial-gradient(var(--color-zinc-400) 1px, transparent 1px)',
            backgroundSize: '22px 22px',
            maskImage: 'radial-gradient(ellipse at top, black 20%, transparent 78%)',
          }}
        />
      </div>
      <div className="mb-6 self-center sm:self-end"><ThemeSwitcher /></div>
      <div className="my-auto w-full max-w-[420px] animate-pop-in py-3 sm:pb-12">
        <Link to="/" aria-label="Opsvorn home" className="focus-ring mx-auto mb-8 block w-fit rounded-lg">
          <Wordmark className="h-auto w-48" />
        </Link>
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-(--panel-shadow) sm:p-8">
          <h1 className="text-[22px] font-semibold tracking-tight text-zinc-50">{title}</h1>
          {subtitle && <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">{subtitle}</p>}
          <div className="mt-6 [&_input]:h-10 [&_label]:text-[13px]">{children}</div>
        </div>
        {footer && <div className="mt-6 text-center text-xs text-zinc-600">{footer}</div>}
      </div>
    </main>
  );
}

type Step =
  | { kind: 'password' }
  | { kind: 'mfa'; challenge: string; recovery: boolean }
  | { kind: 'enroll'; challenge: string; enrollment: MfaEnrollment }
  | { kind: 'codes'; codes: string[] };

function ErrorBox({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div role="alert" className="flex gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
      <TriangleAlert className="mt-px size-3.5 shrink-0 text-rose-400" />
      <div className="min-w-0">
        {title && <div className="font-medium text-rose-100">{title}</div>}
        <div className="break-words">{children}</div>
      </div>
    </div>
  );
}

function Divider({ children }: { children: ReactNode }) {
  return (
    <div className="my-4 flex items-center gap-3 text-[11px] text-zinc-600">
      <span className="h-px flex-1 bg-zinc-800" />
      {children}
      <span className="h-px flex-1 bg-zinc-800" />
    </div>
  );
}

const linkButton = 'cursor-pointer text-xs text-zinc-500 transition-colors hover:text-zinc-200';

export default function Login() {
  useDocumentTitle('Sign in');
  const session = useSession();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [error, setError] = useState<string | null>(null);
  const [ssoError, setSsoError] = useState(() => params.get('sso_error'));
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);

  // Shown once: a reload should not bring the message back.
  useEffect(() => {
    if (!params.has('sso_error')) return;
    const nextParams = new URLSearchParams(params);
    nextParams.delete('sso_error');
    setParams(nextParams, { replace: true });
  }, [params, setParams]);

  const nextParam = params.get('next');
  const next = nextParam && nextParam.startsWith('/') && !nextParam.startsWith('//') ? nextParam : '/';
  const status = session.data as AuthStatusEx | undefined;

  if (session.isLoading) return <LoadingState />;
  if (status?.setupRequired) return <Navigate to="/setup" replace />;
  if (status?.user && !busy && step.kind !== 'codes' && !ssoError) return <Navigate to={next} replace />;

  const org = status?.orgName ?? null;
  const footer = status?.version ? `Opsvorn v${status.version}` : undefined;

  const finish = async () => {
    setBusy(true);
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
    await qc.fetchQuery({ queryKey: SESSION_KEY, queryFn: api.status, staleTime: 0 });
    navigate(next, { replace: true });
  };

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setSsoError(null);
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const result = await authApi.login(email.trim(), password);
      if (result.mfaRequired) {
        setStep({ kind: 'mfa', challenge: result.challenge, recovery: false });
        setBusy(false);
      } else if (result.mfaEnrollmentRequired) {
        const enrollment = await authApi.loginEnroll(result.challenge);
        setStep({ kind: 'enroll', challenge: result.challenge, enrollment });
        setBusy(false);
      } else await finish();
    });
  };

  const submitCode = (value = code) => {
    if (step.kind !== 'mfa' || busy || !value.trim()) return;
    void run(async () => {
      try {
        const result = await authApi.loginMfa(step.recovery ? { challenge: step.challenge, recoveryCode: value.trim() } : { challenge: step.challenge, code: value });
        if (result.recoveryCodesLeft !== undefined && result.recoveryCodesLeft <= 3)
          toast.alert(result.recoveryCodesLeft ? `Only ${result.recoveryCodesLeft} recovery ${result.recoveryCodesLeft === 1 ? 'code' : 'codes'} left` : 'That was your last recovery code', {
            description: 'Generate a new set in Profile → Security.',
            href: '/profile?tab=security',
          });
        await finish();
      } catch (err) {
        setCode('');
        throw err;
      }
    });
  };

  const restart = () => {
    setStep({ kind: 'password' });
    setPassword('');
    setCode('');
    setError(null);
  };

  if (step.kind === 'mfa')
    return (
      <AuthLayout
        title="Two-factor authentication"
        subtitle={step.recovery ? 'Enter one of the recovery codes you saved when you turned on two-factor.' : 'Enter the 6-digit code from your authenticator app.'}
        footer={footer}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submitCode();
          }}
        >
          <div className="flex items-center gap-2 rounded-md bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
            <ShieldCheck className="size-3.5 shrink-0 text-emerald-400" />
            <span className="min-w-0 flex-1 truncate">{email.trim()}</span>
            <button type="button" className={linkButton} onClick={restart}>
              Not you?
            </button>
          </div>
          {step.recovery ? (
            <Field label="Recovery code" htmlFor="recovery-code">
              <Input
                id="recovery-code"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                mono
                leading={<KeyRound />}
                placeholder="xxxx-xxxx"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                maxLength={64}
              />
            </Field>
          ) : (
            <CodeInput autoFocus value={code} onChange={setCode} onComplete={submitCode} invalid={Boolean(error)} disabled={busy} />
          )}
          {error && <ErrorBox>{error}</ErrorBox>}
          <Button type="submit" variant="primary" size="lg" loading={busy} disabled={step.recovery ? !code.trim() : code.length !== 6} className="w-full">
            Verify <ArrowRight className="size-4" />
          </Button>
          <button
            type="button"
            className={linkButton}
            onClick={() => {
              setStep({ ...step, recovery: !step.recovery });
              setCode('');
              setError(null);
            }}
          >
            {step.recovery ? 'Use your authenticator app instead' : 'Lost your phone? Use a recovery code'}
          </button>
        </form>
      </AuthLayout>
    );

  if (step.kind === 'enroll')
    return (
      <AuthLayout title="Set up two-factor authentication" subtitle={`${org ?? 'Your organization'} asks for a second step when you sign in. It takes a minute.`} footer={footer}>
        <EnrollmentSteps
          enrollment={step.enrollment}
          busy={busy}
          error={error}
          onActivate={(value) =>
            void run(async () => {
              const result = await authApi.loginActivate(step.challenge, value);
              setStep({ kind: 'codes', codes: result.recoveryCodes });
              setBusy(false);
            })
          }
          footer={
            <button type="button" className={linkButton} onClick={restart}>
              <ArrowLeft className="mr-1 inline size-3" />
              Back to sign in
            </button>
          }
        />
      </AuthLayout>
    );

  if (step.kind === 'codes')
    return (
      <AuthLayout title="Save your recovery codes" subtitle="If you lose your phone, each code signs you in once. Keep them somewhere safe, like a password manager." footer={footer}>
        <div className="flex flex-col gap-4">
          <RecoveryCodes codes={step.codes} account={email.trim()} />
          <Button variant="primary" size="lg" className="w-full" loading={busy} onClick={() => void finish()}>
            I’ve saved them, continue <ArrowRight className="size-4" />
          </Button>
        </div>
      </AuthLayout>
    );

  const providers = status?.sso ?? [];
  const passwordAllowed = status?.passwordLogin !== false;
  const passwordVisible = passwordAllowed || showPassword || providers.length === 0;
  const ssoHref = (id: string) => {
    const hint = email.trim();
    return ssoStartUrl(id, next) + (hint ? `&login_hint=${encodeURIComponent(hint)}` : '');
  };

  return (
    <AuthLayout
      title="Sign in to Opsvorn"
      subtitle={org ? `Welcome back to ${org}` : 'Uptime, synthetics and on-call in one place'}
      footer={footer}
    >
      {ssoError && (
        <div className="mb-4 flex flex-col gap-3">
          <ErrorBox title="Single sign-on didn’t finish">{ssoError}</ErrorBox>
          {status?.user && (
            <ButtonLink to={next} replace className="w-full">
              Continue as {status.user.name}
            </ButtonLink>
          )}
        </div>
      )}
      {providers.length > 0 && (
        <div className="flex flex-col gap-2">
          {providers.map((p) => (
            <a key={p.id} href={ssoHref(p.id)} className={buttonClass('secondary', 'lg', 'w-full')}>
              <PresetMark preset={p.preset} size="xs" />
              <span className="truncate">Continue with {p.name}</span>
            </a>
          ))}
        </div>
      )}
      {providers.length > 0 && passwordVisible && <Divider>{passwordAllowed ? 'or with your password' : 'owner emergency access'}</Divider>}
      {passwordVisible ? (
        <form onSubmit={submitPassword} className="flex flex-col gap-4">
          {!passwordAllowed && providers.length > 0 && (
            <p className="text-xs leading-relaxed text-zinc-500">Only owners on the break-glass list can sign in with a password while single sign-on is enforced.</p>
          )}
          <Field label="Email" htmlFor="email">
            <Input
              id="email"
              type="email"
              autoComplete="username"
              required
              autoFocus={providers.length === 0 || !passwordAllowed}
              leading={<Mail />}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
            />
          </Field>
          <Field label="Password" htmlFor="password">
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              required
              leading={<Lock />}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </Field>
          {error && <ErrorBox>{error}</ErrorBox>}
          <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-1 w-full">
            Sign in <ArrowRight className="size-4" />
          </Button>
        </form>
      ) : (
        <div className="mt-4 flex flex-col items-center gap-2 text-center">
          <p className="text-xs text-zinc-500">{org ?? 'Your organization'} signs in with single sign-on.</p>
          <button type="button" className={linkButton} onClick={() => setShowPassword(true)}>
            Owner emergency access
          </button>
        </div>
      )}
    </AuthLayout>
  );
}
