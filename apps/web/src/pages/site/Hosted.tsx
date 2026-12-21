import { clsx } from 'clsx';
import { ArrowRight, ArrowUpRight, Building2, Check, Layers, LockKeyhole, Mail, Server, Siren } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import {
  discountPercent, hostedRates, priceEstimate, slugError, starterQuantities, workspaceOrigin, type BillingCycle, type Quantities,
} from '../../../../server/src/shared/hosting';
import { eyebrow, input, primary, textLink } from './layout';

const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 3 });
const unitPrice = (cents: number) => usd(cents * (100 - discountPercent) / 100);
const sources = [
  ['PagerDuty Professional', 'https://www.pagerduty.com/pricing/'],
  ['Datadog list prices', 'https://www.datadoghq.com/pricing/list/'],
] as const;

function selections(params: URLSearchParams) {
  const cycle: BillingCycle = params.get('billing') === 'monthly' ? 'monthly' : 'annual';
  const quantities = { ...starterQuantities };
  for (const { id } of hostedRates) {
    const value = Number(params.get(id));
    if (Number.isInteger(value) && value >= (id === 'seats' ? 1 : 0) && value <= 1_000_000) quantities[id] = value;
  }
  return { cycle, quantities };
}

function planQuery(cycle: BillingCycle, quantities: Quantities) {
  const params = new URLSearchParams({ billing: cycle });
  for (const { id } of hostedRates) if (quantities[id]) params.set(id, String(quantities[id]));
  return params.toString();
}

export function Pricing({ standalone }: { standalone: boolean }) {
  const [plan, setPlan] = useState({ cycle: 'annual' as BillingCycle, quantities: starterQuantities });
  useEffect(() => setPlan(selections(new URLSearchParams(location.search))), []);
  const { cycle, quantities } = plan;
  const quote = priceEstimate(cycle, quantities);
  const signup = `/signup?${planQuery(cycle, quantities)}`;
  const summaries = [
    { icon: Siren, copy: 'Rotations, escalation policies, incident updates and status pages.' },
    { icon: Server, copy: 'Cloud host metrics, operational events, alerts and shared dashboards.' },
    { icon: Layers, copy: 'Bring application logs into search and set thresholds for errors.' },
  ];
  return (
    <>
      <div className="mx-auto max-w-3xl text-center">
        <p className={eyebrow}>Hosted pricing · Launch estimate</p>
        <h1 className="mt-4 text-4xl font-semibold tracking-[-0.04em] text-balance sm:text-6xl">One workspace for your whole team.</h1>
        <p className="mx-auto mt-5 max-w-2xl text-lg leading-relaxed text-zinc-300">
          Your own organization address, hosted by Opsvorn. Start with on-call and add the cloud telemetry you need.
        </p>
        <div className="mt-7 inline-flex rounded-xl border border-zinc-700 bg-zinc-900 p-1" role="group" aria-label="Billing cycle">
          {(['annual', 'monthly'] as const).map((v) => (
            <button key={v} type="button" aria-pressed={v === cycle} onClick={() => setPlan({ ...plan, cycle: v })}
              className="focus-ring cursor-pointer rounded-lg px-5 py-2 text-sm font-semibold text-zinc-400 aria-pressed:bg-accent-600 aria-pressed:text-white">
              {v === 'annual' ? 'Annual' : 'Monthly'}
            </button>
          ))}
        </div>
      </div>
      <div className="mt-10 grid grid-cols-1 gap-4 md:grid-cols-3">
        {summaries.map(({ icon: Icon, copy }, i) => {
          const rate = hostedRates[i]!;
          return (
            <section key={rate.id} className={clsx('rounded-2xl border bg-zinc-900 p-6 lg:p-8', i ? 'border-zinc-800' : 'border-accent-400/50 bg-linear-to-br from-accent-400/10 to-zinc-900')}>
              <Icon className="size-6 text-accent-300" />
              <h2 className="mt-4 text-lg font-semibold">{rate.name}</h2>
              <div className="mt-5 text-4xl font-bold tracking-tight tabular-nums">{unitPrice(rate[cycle])}</div>
              <p className="mt-2 text-sm text-zinc-400">per {rate.unit}{rate.id === 'logs' ? ' ingested' : ' / month'} · billed {cycle === 'annual' ? 'annually' : 'monthly'}</p>
              <p className="mt-5 text-base leading-relaxed text-zinc-300">{copy}</p>
            </section>
          );
        })}
      </div>
      <section className="mt-14 grid grid-cols-1 items-start gap-7 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Estimate your monthly usage</h2>
          <p className="mt-2 text-sm leading-relaxed text-zinc-400">USD. Enter a count of each unit. Each Opsvorn rate is {discountPercent}% below the US list rate shown beside it.</p>
          <div className="mt-5 divide-y divide-zinc-800 border-y border-zinc-800">
            {hostedRates.map((r) => (
              <div key={r.id} className="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-2 py-4 sm:grid-cols-[minmax(0,1fr)_8rem_6rem] sm:gap-4">
                <div>
                  <label htmlFor={`qty-${r.id}`} className="font-semibold">{r.name}</label>
                  <p className="mt-1 text-sm text-zinc-400">{r.reference} · {usd(r[cycle])} per {r.unit}</p>
                </div>
                <div className="col-start-1 text-sm font-medium text-accent-300 sm:col-start-auto sm:text-right">{unitPrice(r[cycle])} / {r.unit}</div>
                <input id={`qty-${r.id}`} type="number" min={r.id === 'seats' ? 1 : 0} max={1_000_000} inputMode="numeric" className={clsx(input, 'col-start-2 row-span-2 row-start-1 px-2 sm:col-start-auto sm:row-auto')}
                  value={quantities[r.id]} onChange={(e) => {
                    const n = Math.max(r.id === 'seats' ? 1 : 0, Math.min(1_000_000, Math.floor(Number(e.target.value))));
                    setPlan({ cycle, quantities: { ...quantities, [r.id]: n } });
                  }} />
              </div>
            ))}
          </div>
        </div>
        <aside className="min-w-0 rounded-2xl border border-zinc-800 bg-zinc-900 p-6 lg:sticky lg:top-28">
          <p className={eyebrow}>Your estimate</p>
          <div aria-live="polite" className="my-4 wrap-anywhere">
            <output className="block text-3xl font-bold tracking-tight tabular-nums">{usd(quote.monthlyCents)}</output>
            <p className="mt-1 text-sm text-zinc-400">per month · {cycle === 'annual' ? `${usd(quote.termCents)} per year` : 'billed monthly'}</p>
            <p className="mt-4 text-sm font-medium text-emerald-300">Save {usd(quote.referenceCents - quote.monthlyCents)} per month vs. the listed rates</p>
          </div>
          <div className="space-y-3 border-t border-zinc-800 py-5">
            {['Your own Opsvorn subdomain', 'Dashboards and alert rules', 'On-call import and escalation'].map((label) =>
              <p key={label} className="flex items-center gap-2 text-sm"><Check className="size-4 shrink-0 text-accent-300" />{label}</p>)}
          </div>
          <Link className={clsx(primary, 'w-full')} to={standalone ? signup : `https://opsvorn.com${signup}`}>Set up your organization <ArrowRight className="size-4" /></Link>
          <p className="mt-4 text-xs leading-relaxed text-zinc-400">Estimate only. Taxes and separate delivery provider charges for messages and calls are not included.</p>
        </aside>
      </section>
      <p className="mt-7 max-w-3xl text-sm leading-relaxed text-zinc-400">
        References checked December 21, 2026: {sources.map(([label, url], i) =>
          <span key={url}>{i ? ' and ' : ''}<a className={textLink} href={url} target="_blank" rel="noreferrer">{label}<ArrowUpRight className="size-3" /></a></span>)}.
        We compare like billing periods and units, not identical bundles or negotiated contracts. Your actual savings depend on usage and included allowances.
      </p>
    </>
  );
}

type Availability = { mode: 'hosted' | 'accounts' | 'preview'; origin: string; available?: boolean };

async function submitRegistration(path: 'start' | 'complete', data: object) {
  const response = await fetch(`/api/organizations/${path}`, {
    method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const result: { error?: string; challenge?: string; workspace?: string } = await response.json();
  if (!response.ok) throw new Error(result.error || 'Registration failed. Please try again.');
  return result;
}

export function WorkspaceAccess({ register }: { register: boolean }) {
  const [hosting, setHosting] = useState<Availability>();
  const [plan, setPlan] = useState({ cycle: 'annual' as BillingCycle, quantities: starterQuantities });
  const [details, setDetails] = useState({ orgName: '', name: '', email: '', slug: '' });
  const [slugEdited, setSlugEdited] = useState(false);
  const [challenge, setChallenge] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const selected = selections(new URLSearchParams(location.search));
    setPlan(selected);
    fetch('/hosting.json', { cache: 'no-store', signal: abort.signal }).then(async (res) => {
      if (!res.ok) throw new Error('Workspace service unavailable.');
      const info: Availability = await res.json();
      if (info.mode === 'accounts' && register) {
        location.replace(`https://accounts.opsvorn.com/signup?${planQuery(selected.cycle, selected.quantities)}`);
        return;
      }
      setHosting(info);
    }).catch(() => { if (!abort.signal.aborted) setError('Could not check workspace availability. Reload this page to try again.'); });
    return () => abort.abort();
  }, [register]);
  const root = hosting?.origin ?? 'https://opsvorn.com';
  const domain = new URL(root).host;
  const { slug } = details;
  const ready = hosting?.mode === 'hosted' && hosting.available;
  const quote = priceEstimate(plan.cycle, plan.quantities);
  const priceLink = `/pricing?${planQuery(plan.cycle, plan.quantities)}`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = slugError(slug);
    if (problem) return setError(problem);
    if (!register) {
      if (hosting?.mode === 'preview') return setError('Hosted sign-in is not open yet. No credentials are needed on this page.');
      location.assign(`${workspaceOrigin(root, slug)}/login`);
      return;
    }
    if (!ready || busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (!challenge) {
        const result = await submitRegistration('start', { ...details, ...plan });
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
  return (
    <section className="mx-auto max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-(--panel-shadow) sm:p-9">
      {challenge ? <Mail className="mb-5 size-7 text-accent-300" /> : register ? <Building2 className="mb-5 size-7 text-accent-300" /> : <LockKeyhole className="mb-5 size-7 text-accent-300" />}
      <h1 className="text-2xl font-semibold tracking-tight">{challenge ? 'Verify your email' : register ? 'Create your organization' : 'Log in to Opsvorn'}</h1>
      <p className="mt-3 text-base leading-relaxed wrap-anywhere text-zinc-400">
        {challenge ? `Enter the code sent to ${details.email} within 10 minutes to create ${slug}.${domain}.` :
          register ? 'Give your team its own Opsvorn workspace. Choose the address everyone will use to sign in.' : 'Enter your organization’s subdomain. You’ll enter your password only on your team’s workspace.'}
      </p>
      {register && !challenge && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-zinc-950 p-4 text-sm">
          <span className="wrap-anywhere">{usd(quote.monthlyCents)}/mo estimate · {plan.cycle}</span>
          <Link to={priceLink} className={textLink}>Edit plan</Link>
        </div>
      )}
      {register && hosting && !ready && (
        <div className="mt-5 rounded-xl border border-amber-400/35 bg-amber-400/5 p-4 text-sm leading-relaxed text-amber-300" role="status">
          {hosting.mode === 'preview' ? 'Hosted registration is not open yet. Preview your address below. No information is submitted or reserved.' : 'All workspaces are currently allocated. Please try again later.'}
        </div>
      )}
      <form onSubmit={submit} className="mt-6 space-y-4 text-sm font-semibold">
        {!challenge ? (
          <>
            {register && ready && <label className="block">Organization name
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
              {slug && <p className="mt-2 font-normal wrap-anywhere text-zinc-400">{slugError(slug) ?? workspaceOrigin(root, slug)}</p>}
            </div>
            {register && ready && (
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
        {(!register || ready) && (
          <button type="submit" disabled={busy || !hosting} className={clsx(primary, 'w-full cursor-pointer')}>
            {busy ? 'Please wait…' : !register ? 'Continue' : challenge ? 'Create organization' : 'Send verification code'} <ArrowRight className="size-4" />
          </button>
        )}
      </form>
      {hosting?.mode === 'preview'
        ? <Link className={clsx(textLink, 'mt-6')} to="/#demo">Try the interactive demo <ArrowRight className="size-4 shrink-0" /></Link>
        : <Link className={clsx(textLink, 'mt-6')} to={register ? '/login' : '/signup'}>{register ? 'Already have a workspace? Log in' : 'Create an organization'} <ArrowRight className="size-4 shrink-0" /></Link>}
    </section>
  );
}
