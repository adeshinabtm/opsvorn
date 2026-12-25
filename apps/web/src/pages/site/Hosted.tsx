import { clsx } from 'clsx';
import { ArrowRight, Building2, Check, LockKeyhole, Mail, ServerCog } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { slugError, workspaceOrigin } from '@shared/hosting';
import { input, primary, textLink } from './layout';

/** Whether this copy of the site belongs to a server that hosts organizations, which visitors can join. */
type Availability = { mode: 'hosted' | 'site'; origin: string; available?: boolean };
export type Hosting = Availability | undefined | null;

export function useHosting() {
  const [hosting, setHosting] = useState<Hosting>();
  useEffect(() => {
    const abort = new AbortController();
    fetch('/hosting.json', { cache: 'no-store', signal: abort.signal }).then(async (res) => {
      if (!res.ok) throw new Error('Workspace service unavailable.');
      const info: Availability = await res.json();
      if (!['hosted', 'site'].includes(info.mode) || new URL(info.origin).origin !== info.origin) {
        throw new Error('Invalid workspace configuration.');
      }
      setHosting(info);
    }).catch(() => { if (!abort.signal.aborted) setHosting(null); });
    return () => abort.abort();
  }, []);
  return hosting;
}

async function submitRegistration(path: 'start' | 'complete', data: object) {
  const response = await fetch(`/api/organizations/${path}`, {
    method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const result: { error?: string; challenge?: string; workspace?: string } = await response.json();
  if (!response.ok) throw new Error(result.error || 'Registration failed. Please try again.');
  return result;
}

export function WorkspaceAccess({ register, hosting }: { register: boolean; hosting: Hosting }) {
  const [details, setDetails] = useState({ orgName: '', name: '', email: '', slug: '' });
  const [slugEdited, setSlugEdited] = useState(false);
  const [challenge, setChallenge] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const root = hosting?.origin ?? 'https://opsvorn.com';
  const domain = new URL(root).host;
  const { slug } = details;
  const ready = hosting?.available;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hosting || busy) return;
    const problem = slugError(slug);
    if (problem) return setError(problem);
    if (!register) {
      location.assign(`${workspaceOrigin(root, slug)}/login`);
      return;
    }
    if (!ready) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (!challenge) {
        const result = await submitRegistration('start', { ...details, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
        if (!result.challenge) throw new Error('No verification challenge received.');
        setChallenge(result.challenge);
      } else {
        if (form.get('password') !== form.get('confirm')) throw new Error('The passwords do not match.');
        const result = await submitRegistration('complete', { challenge, code: form.get('code'), password: form.get('password') });
        if (result.workspace !== workspaceOrigin(root, slug)) throw new Error('Could not confirm the workspace address.');
        setWorkspace(result.workspace);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (workspace) return (
    <section className="mx-auto max-w-xl text-center">
      <Check className="mx-auto mb-5 size-10 text-emerald-300" />
      <h1 className="text-3xl font-semibold">Your organization is ready</h1>
      <p className="my-5 wrap-anywhere text-zinc-300">Sign in to {details.orgName} at <strong>{new URL(workspace).host}</strong> with the owner account you just created.</p>
      <a className={primary} href={`${workspace}/login`}>Open workspace login <ArrowRight className="size-4" /></a>
    </section>
  );
  // Without a multi-organization gateway there is nothing to sign in to here: every team runs its own server.
  if (hosting?.mode === 'site') return (
    <section className="mx-auto max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-(--panel-shadow) sm:p-9">
      <ServerCog className="mb-5 size-7 text-accent-300" />
      <h1 className="text-2xl font-semibold tracking-tight">{register ? 'Create your workspace on your own server' : 'Sign in at your own server'}</h1>
      <p className="mt-3 text-base leading-relaxed text-zinc-300">
        {register
          ? 'Opsvorn runs where you install it, so there is no account to create here. Install it, open it in a browser and set up the first account.'
          : 'Opsvorn runs where your team installed it. Open that address, for example https://opsvorn.example.com, and sign in there.'}
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-5">
        <Link className={primary} to="/install">Install Opsvorn <ArrowRight className="size-4 shrink-0" /></Link>
        <a className={textLink} href="/demo/">Open the live demo <ArrowRight className="size-4 shrink-0" /></a>
      </div>
    </section>
  );
  return (
    <section className="mx-auto max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-(--panel-shadow) sm:p-9">
      {challenge ? <Mail className="mb-5 size-7 text-accent-300" /> : register ? <Building2 className="mb-5 size-7 text-accent-300" /> : <LockKeyhole className="mb-5 size-7 text-accent-300" />}
      <h1 className="text-2xl font-semibold tracking-tight">{challenge ? 'Verify your email' : register ? 'Create your organization' : 'Log in to Opsvorn'}</h1>
      {hosting === null ? (
        <p role="alert" className="mt-4 text-rose-300">Could not check workspace availability. <button type="button" onClick={() => location.reload()} className={textLink}>Reload this page</button></p>
      ) : !hosting ? (
        <p role="status" className="mt-4 text-zinc-300">Checking workspace availability…</p>
      ) : register && !ready ? (
        <p role="status" className="mt-4 text-amber-300">All workspaces are currently allocated. Please try again later.</p>
      ) : <p className="mt-3 text-base leading-relaxed wrap-anywhere text-zinc-400">
        {challenge ? `Enter the code sent to ${details.email} within 10 minutes to create ${slug}.${domain}.` :
          register ? 'Give your team its own Opsvorn workspace. Choose the address everyone will use to sign in.' : 'Enter your organization’s subdomain. You’ll enter your password only on your team’s workspace.'}
      </p>}
      {hosting && (!register || ready) && <form onSubmit={submit} className="mt-6 space-y-4 text-sm font-semibold">
        {!challenge ? (
          <>
            {register && <label className="block">Organization name
              <input className={clsx(input, 'mt-2')} disabled={busy} autoComplete="organization" required maxLength={100} value={details.orgName} onChange={(e) => {
                const orgName = e.target.value;
                setDetails({ ...details, orgName, slug: slugEdited ? slug : orgName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '') });
              }} />
            </label>}
            <div>
              <label htmlFor="workspace-slug">Organization subdomain</label>
              <div className="mt-2 flex items-center gap-1 rounded-lg border border-zinc-600 pr-3 focus-within:outline-2 focus-within:outline-accent-400">
                <input id="workspace-slug" className="h-12 min-w-0 flex-1 pl-3 text-base outline-none" disabled={busy} autoCapitalize="none" autoComplete="off" required maxLength={48}
                  placeholder="northstar" value={slug} onChange={(e) => { setSlugEdited(true); setDetails({ ...details, slug: e.target.value.trim().toLowerCase() }); setError(''); }} />
                <span className="text-xs text-zinc-400">.{domain}</span>
              </div>
              {slug && <p role="status" className="mt-2 font-normal wrap-anywhere text-zinc-400">{slugError(slug) ?? workspaceOrigin(root, slug)}</p>}
            </div>
            {register && (
              <>
                <label className="block">Your name<input className={clsx(input, 'mt-2')} required autoComplete="name" maxLength={100} disabled={busy} value={details.name} onChange={(e) => setDetails({ ...details, name: e.target.value })} /></label>
                <label className="block">Work email<input className={clsx(input, 'mt-2')} type="email" required autoComplete="email" disabled={busy} value={details.email} onChange={(e) => setDetails({ ...details, email: e.target.value })} /></label>
              </>
            )}
          </>
        ) : (
          <>
            <label className="block">Verification code<input className={clsx(input, 'mt-2')} required name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" maxLength={8} /></label>
            <label className="block">Owner password<input className={clsx(input, 'mt-2')} required name="password" type="password" minLength={12} maxLength={200} autoComplete="new-password" placeholder="At least 12 characters" /></label>
            <label className="block">Confirm password<input className={clsx(input, 'mt-2')} required name="confirm" type="password" autoComplete="new-password" /></label>
            <button type="button" disabled={busy} className={textLink} onClick={() => { setChallenge(''); setError(''); }}>Change details or request another code</button>
          </>
        )}
        {error && <p role="alert" className="text-sm font-medium text-rose-300">{error}</p>}
        <button type="submit" disabled={busy} className={clsx(primary, 'w-full cursor-pointer')}>
          {busy ? 'Please wait…' : !register ? 'Continue' : challenge ? 'Create organization' : 'Send verification code'} <ArrowRight className="size-4" />
        </button>
      </form>}
      {hosting && (
        <Link className={clsx(textLink, 'mt-6')} to={register ? '/login' : '/signup'}>
          {register ? 'Already have a workspace? Log in' : 'Create an organization'} <ArrowRight className="size-4 shrink-0" />
        </Link>
      )}
    </section>
  );
}
