import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Building2Icon, Lock, Mail, UserRound } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api';
import { SESSION_KEY, useSession } from '../../lib/auth';
import { browserTimezone } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { Field, Input } from '../../components/form';
import { LoadingState } from '../../components/data';
import { Button } from '../../components/ui';
import { AuthLayout } from './layout';

export default function Setup() {
  useDocumentTitle('Welcome');
  const session = useSession();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState({ orgName: '', name: '', email: '', password: '', confirm: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (session.isLoading) return <LoadingState />;
  if (session.data && !session.data.setupRequired && !busy) return <Navigate to={session.data.user ? '/' : '/login'} replace />;

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (form.password.length < 8) return setError('Password must be at least 8 characters');
    if (form.password !== form.confirm) return setError('Passwords do not match');
    setBusy(true);
    try {
      await api.setup({ name: form.name.trim(), email: form.email.trim(), password: form.password, orgName: form.orgName.trim() || undefined, timezone: browserTimezone() });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
      await qc.fetchQuery({ queryKey: SESSION_KEY, queryFn: api.status, staleTime: 0 });
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthLayout title="Set up Opsvorn" subtitle="Create the owner account for your workspace. You can invite your team afterwards.">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Organization name" htmlFor="org" hint="Shown in the sidebar and in notifications.">
          <Input id="org" leading={<Building2Icon />} value={form.orgName} onChange={set('orgName')} placeholder="Acme Inc." autoFocus />
        </Field>
        <Field label="Your name" htmlFor="name" required>
          <Input id="name" required leading={<UserRound />} value={form.name} onChange={set('name')} placeholder="Ada Lovelace" autoComplete="name" />
        </Field>
        <Field label="Email" htmlFor="email" required>
          <Input id="email" type="email" required leading={<Mail />} value={form.email} onChange={set('email')} placeholder="you@company.com" autoComplete="username" />
        </Field>
        <div className="grid gap-4 min-[410px]:grid-cols-2">
          <Field label="Password" htmlFor="password" required>
            <Input id="password" type="password" required minLength={8} leading={<Lock />} value={form.password} onChange={set('password')} autoComplete="new-password" />
          </Field>
          <Field label="Confirm" htmlFor="confirm" required>
            <Input id="confirm" type="password" required leading={<Lock />} value={form.confirm} onChange={set('confirm')} autoComplete="new-password" />
          </Field>
        </div>
        {error && <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{error}</div>}
        <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-1 w-full">
          Create workspace <ArrowRight className="size-4" />
        </Button>
      </form>
    </AuthLayout>
  );
}
