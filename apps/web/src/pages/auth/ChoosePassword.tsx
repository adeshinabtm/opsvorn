// What an emailed link opens: choosing the first password after an invitation, or a new one.
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Lock, Mail } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../lib/api';
import { LoadingState } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Button, ButtonLink } from '../../components/ui';
import { authApi } from './api';
import { AuthLayout, ErrorBox } from './layout';

export function ChoosePassword({
  token,
  org,
  footer,
  busy,
  error,
  onChoose,
}: {
  token: string;
  org: string | null;
  footer?: string;
  busy: boolean;
  error: string | null;
  onChoose: (password: string) => void;
}) {
  const link = useQuery({
    queryKey: ['password-link', token],
    queryFn: () => authApi.checkPasswordLink(token),
    enabled: Boolean(token),
    retry: false,
    staleTime: Infinity,
  });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [mismatch, setMismatch] = useState(false);

  if (link.isLoading) return <LoadingState />;
  if (!link.data)
    return (
      <AuthLayout title="This link can’t be used" footer={footer}>
        <div className="flex flex-col gap-4">
          <ErrorBox>{token ? errorMessage(link.error) : 'Part of the link is missing. Open it from the email again.'}</ErrorBox>
          <p className="text-xs leading-relaxed text-zinc-500">For a new link, choose “Forgot password?” on the sign-in page and enter your email address.</p>
          <ButtonLink to="/login" replace variant="primary" size="lg" className="w-full">
            Go to sign in <ArrowRight className="size-4" />
          </ButtonLink>
        </div>
      </AuthLayout>
    );

  const { email, name, invited } = link.data;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const same = password === confirm;
    setMismatch(!same);
    if (same) onChoose(password);
  };

  return (
    <AuthLayout
      title={invited ? `Welcome, ${name.split(' ')[0]}` : 'Choose a new password'}
      subtitle={invited ? `Choose a password to join ${org ? `${org} on Opsvorn` : 'Opsvorn'}.` : 'You are signed out on your other devices when you save it.'}
      footer={footer}
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Email" htmlFor="email">
          <Input id="email" type="email" autoComplete="username" readOnly leading={<Mail />} value={email} />
        </Field>
        <Field label="Password" htmlFor="password" hint="At least 8 characters.">
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            autoFocus
            leading={<Lock />}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Field label="Repeat password" htmlFor="confirm" error={mismatch && password !== confirm ? 'The passwords are different' : undefined}>
          <Input id="confirm" type="password" autoComplete="new-password" required leading={<Lock />} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </Field>
        {error && <ErrorBox>{error}</ErrorBox>}
        <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-1 w-full">
          Save and sign in <ArrowRight className="size-4" />
        </Button>
      </form>
    </AuthLayout>
  );
}
