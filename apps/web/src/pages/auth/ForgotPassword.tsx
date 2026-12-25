import { ArrowLeft, ArrowRight, Mail, MailCheck } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../lib/api';
import { Field, Input } from '../../components/form';
import { Button } from '../../components/ui';
import { authApi } from './api';
import { AuthLayout, ErrorBox, linkButton } from './layout';

export function ForgotPassword({
  email,
  setEmail,
  canEmail,
  footer,
  onBack,
}: {
  email: string;
  setEmail: (email: string) => void;
  /** False while the workspace has no way to send email. */
  canEmail: boolean;
  footer?: string;
  onBack: () => void;
}) {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const back = (
    <button type="button" className={linkButton} onClick={onBack}>
      <ArrowLeft className="mr-1 inline size-3" />
      Back to sign in
    </button>
  );

  if (!canEmail)
    return (
      <AuthLayout title="Forgot your password?" subtitle="This workspace can’t send email yet, so ask an owner or admin to set a new password for you." footer={footer}>
        <div className="text-center">{back}</div>
      </AuthLayout>
    );

  if (sentTo)
    return (
      <AuthLayout title="Check your email" footer={footer}>
        <div className="flex flex-col items-center gap-4 text-center">
          <span className="grid size-11 place-items-center rounded-full bg-emerald-500/10 text-emerald-400">
            <MailCheck className="size-5" />
          </span>
          <p className="text-[13px] leading-relaxed text-zinc-300">
            If <span className="font-medium break-all text-zinc-100">{sentTo}</span> has an account here, a link to choose a new password is on its way.
          </p>
          <p className="text-xs leading-relaxed text-zinc-500">
            Nothing after a few minutes? Look in your spam folder, or{' '}
            <button type="button" className="cursor-pointer underline underline-offset-2 hover:text-zinc-200" onClick={() => setSentTo(null)}>
              try again
            </button>
            .
          </p>
          {back}
        </div>
      </AuthLayout>
    );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await authApi.forgotPassword(email.trim());
      setSentTo(email.trim());
    } catch (err) {
      setError(errorMessage(err));
    }
    setBusy(false);
  };

  return (
    <AuthLayout title="Forgot your password?" subtitle="We’ll email you a link to choose a new one." footer={footer}>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <Field label="Email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="username"
            required
            autoFocus
            leading={<Mail />}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com"
          />
        </Field>
        {error && <ErrorBox>{error}</ErrorBox>}
        <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-1 w-full">
          Email me a link <ArrowRight className="size-4" />
        </Button>
        {back}
      </form>
    </AuthLayout>
  );
}
