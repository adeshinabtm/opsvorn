import { clsx } from 'clsx';
import { ArrowRight, ArrowUpRight, Building2, Check, Copy, LockKeyhole, Mail, RotateCcw } from 'lucide-react';
import { useEffect, useLayoutEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import {
  discountPercent, freePlan, hostedRates, priceEstimate, slugError, starterQuantities, workspaceOrigin, type HostedPlan, type Quantities, type RateId,
} from '../../../../server/src/shared/hosting';
import { copyText } from '../../lib/clipboard';
import { eyebrow, input, primary, textLink } from './layout';

const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 3 });
const unitPrice = (cents: number) => usd(cents * (100 - discountPercent) / 100);
const productGuides: Record<RateId, [slug: string, label: string]> = {
  seats: ['on-call', 'Set up on-call paging'],
  hosts: ['infrastructure', 'Monitor a host'],
  logs: ['log-ingestion', 'Collect and search logs'],
  apm: ['apm', 'Trace a request'],
  metrics: ['custom-metrics', 'Send a custom metric'],
  api: ['api-journeys', 'Check an API journey'],
  browser: ['browser-tests', 'Test a browser flow'],
};

const minQuantity = (id: RateId) => id === 'seats' ? 1 : 0;
const validQuantity = (id: RateId, n: number) => Number.isInteger(n) && n >= minQuantity(id) && n <= 1_000_000;
const validPlan = (quantities: Quantities) => hostedRates.every(({ id }) => validQuantity(id, quantities[id]));
const defaultTeam: HostedPlan = { tier: 'team', cycle: 'annual', quantities: starterQuantities };

function selections(params: URLSearchParams): HostedPlan {
  if (params.get('tier') === 'free') return freePlan;
  const cycle = params.get('billing') === 'monthly' ? 'monthly' : 'annual';
  const quantities = { ...starterQuantities };
  for (const { id } of hostedRates) {
    const value = Number(params.get(id));
    if (validQuantity(id, value)) quantities[id] = value;
  }
  return { tier: 'team', cycle, quantities };
}

function planQuery({ tier, cycle, quantities }: HostedPlan) {
  if (tier === 'free') return 'tier=free';
  const params = new URLSearchParams({ billing: cycle });
  for (const { id } of hostedRates) if (quantities[id]) params.set(id, String(quantities[id]));
  return params.toString();
}

// Prerendered pages have no query string. Restore the selection before the first interactive paint,
// independently of the request which checks account availability.
export function usePricingSignup() {
  const { search } = useLocation();
  const [signup, setSignup] = useState('/signup');
  useLayoutEffect(() => {
    setSignup(`/signup?${planQuery(selections(new URLSearchParams(search)))}`);
  }, [search]);
  return signup;
}

export function Pricing({ standalone, preview }: { standalone: boolean; preview: boolean }) {
  const [, setParams] = useSearchParams();
  const [team, setTeam] = useState(defaultTeam);
  const [free, setFree] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  // Restore the URL once after prerendering. A delayed router update must not overwrite newer typing.
  useLayoutEffect(() => {
    const selected = selections(new URLSearchParams(location.search));
    if (selected.tier === 'free') setFree(true);
    else setTeam(selected);
  }, []);
  function update(next: HostedPlan) {
    setCopyStatus('');
    setFree(next.tier === 'free');
    if (next.tier === 'team') setTeam(next);
    if (validPlan(next.quantities)) {
      setParams(planQuery(next), { replace: true });
    }
  }
  const plan = free ? freePlan : team;
  const { cycle, quantities } = plan;
  const quote = validPlan(quantities) ? priceEstimate(plan) : null;
  const query = planQuery(plan);
  const signup = `/signup?${query}`;
  async function share() {
    const copied = await copyText(`${location.origin}/pricing?${query}`);
    setCopyStatus(copied ? 'Estimate link copied' : 'Copy the link from your address bar instead.');
  }
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={eyebrow}>Opsvorn pricing · USD</p>
        <Link className={textLink} to="/docs/pricing">How pricing works <ArrowRight className="size-4" /></Link>
      </div>
      <h1 className="mt-4 text-3xl font-bold tracking-[-0.04em] text-balance sm:text-5xl">Choose your workspace plan</h1>
      <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2" role="group" aria-label="Workspace plan">
        {[
          { option: freePlan, name: 'Free', price: '$0 / month', description: '1 on-call user, 1 host and 1 GB of logs each month.' },
          { option: team, name: 'Team', price: `From ${unitPrice(hostedRates[0][team.cycle])} / month`, description: 'Choose your team size and add the signals and tests you need.' },
        ].map(({ option, name, price, description }) => (
          <button key={name} type="button" aria-pressed={plan.tier === option.tier} aria-label={name} aria-describedby={`plan-${option.tier}`}
            onClick={() => update(option)}
            className="focus-ring cursor-pointer rounded-2xl border border-zinc-700 bg-zinc-900 p-4 text-left hover:border-accent-400/70 aria-pressed:border-accent-400 aria-pressed:bg-accent-400/5 sm:p-5">
            <span className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span className="inline-flex items-center gap-2 text-lg">
                <span className={clsx('grid size-5 place-items-center rounded-full border', plan.tier === option.tier ? 'border-accent-600 bg-accent-600 text-white' : 'border-zinc-600')}>
                  {plan.tier === option.tier && <Check className="size-3.5" />}
                </span>{name}
              </span>
              <span className="text-sm text-accent-300">{price}</span>
            </span>
            <span id={`plan-${option.tier}`} className="mt-2 block text-sm leading-relaxed text-zinc-300">{description}</span>
          </button>
        ))}
      </div>
      <section aria-label="Pricing calculator" className="mt-6 grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-8">
        <aside className="contents lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1 lg:block lg:rounded-2xl lg:border lg:border-accent-400/35 lg:bg-zinc-900 lg:shadow-(--panel-shadow)">
          <div className="sticky top-16 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-zinc-900 bg-linear-to-br from-orange-400/10 to-zinc-900 p-3 max-lg:border max-lg:border-accent-400/35 max-lg:shadow-(--panel-shadow) sm:p-5 lg:static lg:flex-col-reverse lg:items-stretch lg:gap-6 lg:p-6">
            <div className="min-w-0 wrap-anywhere">
              {quote ? <>
                <p className="text-sm text-zinc-400">
                  <output aria-label="Monthly estimate" className="text-2xl font-bold tracking-tight text-zinc-50 tabular-nums sm:text-3xl">{usd(quote.monthlyCents)}</output> / mo
                </p>
                <p className="mt-1 text-xs text-zinc-400 sm:text-sm">{free ? 'Free plan' : cycle === 'annual' ? `${usd(quote.termCents)} per year` : 'Billed monthly'}</p>
              </> : <p className="font-semibold text-rose-300">Check quantities</p>}
            </div>
            {free ? <span className="font-semibold text-emerald-300">No card required</span> : <div className="flex rounded-xl border border-zinc-700 bg-zinc-900 p-1" role="group" aria-label="Billing cycle">
              {(['annual', 'monthly'] as const).map((v) => (
                <button key={v} type="button" aria-pressed={v === cycle} onClick={() => update({ ...plan, cycle: v })}
                  className="focus-ring flex-1 cursor-pointer rounded-lg px-2 py-2.5 text-xs font-semibold text-zinc-400 aria-pressed:bg-accent-600 aria-pressed:text-white sm:px-5 sm:text-sm">
                  {v === 'annual' ? 'Annual' : 'Monthly'}
                </button>
              ))}
            </div>}
          </div>
          <div className="order-last rounded-2xl bg-zinc-900 p-5 max-lg:border max-lg:border-zinc-800 sm:p-6">
            {quote && <>
              <p className="text-sm leading-relaxed text-zinc-300">{free ? 'Choose Team for more users, higher volumes, custom metrics, traces or synthetic tests.' : 'Share your estimate with your team. The link includes only the billing cycle and quantities.'}</p>
              <button type="button" className={clsx(textLink, 'mt-4 cursor-pointer py-1')} onClick={share}><Copy className="size-4" /> Copy estimate link</button>
              <p role="status" className="text-sm text-zinc-300">{copyStatus}</p>
              <Link className={clsx(primary, 'mt-5 w-full')} to={standalone ? signup : `https://opsvorn.com${signup}`}>
                {preview ? 'Preview your workspace' : 'Set up your organization'} <ArrowRight className="size-4 shrink-0" />
              </Link>
            </>}
            <p className="mt-4 text-xs leading-relaxed text-zinc-400">{preview && 'Registration is not open yet. '}Estimate only. Taxes and separate delivery charges for messages and calls are not included.</p>
          </div>
        </aside>
        <div className="min-w-0 lg:col-start-1 lg:row-start-1">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
            <h2 className="text-xl font-semibold tracking-tight">{free ? 'Included with Free' : 'Monthly usage'}</h2>
            {!free && <div className="flex items-center gap-4">
              <button type="button" className={clsx(textLink, 'cursor-pointer py-2')} onClick={() => update({ ...team, quantities: { ...starterQuantities, seats: 5, hosts: 2, logs: 100 } })}>Use example</button>
              <button type="button" className="focus-ring inline-flex cursor-pointer items-center gap-1.5 rounded py-2 text-sm font-medium text-zinc-400 hover:text-zinc-100" onClick={() => update({ ...team, quantities: starterQuantities })}><RotateCcw className="size-3.5" /> Reset</button>
            </div>}
          </div>
          <div className="divide-y divide-zinc-800 border-y border-zinc-800">
            {hostedRates.map((r) => {
              const quantity = quantities[r.id];
              if (free && !quantity) return null;
              const valid = validQuantity(r.id, quantity);
              const [guide, title] = productGuides[r.id];
              return (
                <div key={r.id} className="grid grid-cols-[minmax(0,1fr)_6.5rem] items-center gap-x-3 gap-y-1.5 py-4 sm:grid-cols-[minmax(0,1fr)_7rem_7.5rem] sm:gap-x-4">
                  <div className={free ? 'sm:col-span-2' : 'max-sm:row-span-2'}>
                    <h3 className="text-base font-semibold">{free ? r.name : <label htmlFor={`qty-${r.id}`}>{r.name}</label>}</h3>
                    {!free && <p id={`rate-${r.id}`} className="mt-1 text-sm font-medium text-accent-300">{unitPrice(r[cycle])} per {r.unit}</p>}
                    <Link to={`/docs/${guide}`} className="focus-ring mt-1 inline-flex scroll-mt-60 items-center gap-1 rounded text-xs leading-relaxed text-zinc-400 hover:text-accent-300 hover:underline">
                      {title} <ArrowUpRight className="size-3 shrink-0" />
                    </Link>
                  </div>
                  {free ? <span className="text-right text-sm font-semibold">{quantity} {r.unit}</span> : <>
                    <input id={`qty-${r.id}`} type="number" required min={minQuantity(r.id)} max={1_000_000} inputMode="numeric"
                      aria-invalid={!valid} aria-describedby={valid ? `rate-${r.id}` : `error-${r.id}`}
                      className={clsx(input, 'scroll-mt-60 px-2 invalid:border-rose-400 lg:scroll-mt-28')}
                      value={Number.isNaN(quantity) ? '' : quantity}
                      onChange={(e) => update({ ...team, quantities: { ...quantities, [r.id]: e.currentTarget.valueAsNumber } })} />
                    <span className="text-right text-sm font-semibold wrap-anywhere tabular-nums">{valid ? unitPrice(r[cycle] * quantity) : '—'}</span>
                  </>}
                  {!valid && <p role="alert" id={`error-${r.id}`} className="col-span-full text-sm text-rose-300">For {r.name}, enter a whole number from {minQuantity(r.id)} to 1,000,000.</p>}
                </div>
              );
            })}
          </div>
        </div>
      </section>
    </>
  );
}

type Availability = { mode: 'hosted' | 'accounts' | 'preview'; origin: string; available?: boolean };
export type Hosting = Availability | undefined | null;

export function useHosting(standalone: boolean) {
  const [hosting, setHosting] = useState<Hosting>();
  useEffect(() => {
    if (!standalone) return;
    const abort = new AbortController();
    fetch('/hosting.json', { cache: 'no-store', signal: abort.signal }).then(async (res) => {
      if (!res.ok) throw new Error('Workspace service unavailable.');
      const info: Availability = await res.json();
      if (!['accounts', 'hosted', 'preview'].includes(info.mode) || new URL(info.origin).origin !== info.origin) {
        throw new Error('Invalid workspace configuration.');
      }
      setHosting(info);
    }).catch(() => { if (!abort.signal.aborted) setHosting(null); });
    return () => abort.abort();
  }, [standalone]);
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
  const [plan, setPlan] = useState(defaultTeam);
  const [details, setDetails] = useState({ orgName: '', name: '', email: '', slug: '' });
  const [slugEdited, setSlugEdited] = useState(false);
  const [challenge, setChallenge] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    const selected = selections(new URLSearchParams(location.search));
    setPlan(selected);
    if (hosting?.mode === 'accounts' && register) {
      location.replace(`https://accounts.opsvorn.com/signup?${planQuery(selected)}`);
    }
  }, [register, hosting]);
  const root = hosting?.origin ?? 'https://opsvorn.com';
  const domain = new URL(root).host;
  const { slug } = details;
  const ready = hosting?.mode === 'hosted' && hosting.available;
  const preview = hosting?.mode === 'preview';
  const quote = priceEstimate(plan);
  const priceLink = `/pricing?${planQuery(plan)}`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hosting || preview || busy) return;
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
      <h1 className="text-2xl font-semibold tracking-tight">{challenge ? 'Verify your email' : !register ? 'Log in to Opsvorn' : preview ? 'Preview your workspace' : 'Create your organization'}</h1>
      {hosting === null ? (
        <p role="alert" className="mt-4 text-rose-300">Could not check workspace availability. <button type="button" onClick={() => location.reload()} className={textLink}>Reload this page</button></p>
      ) : !hosting || (register && hosting.mode === 'accounts') ? (
        <p role="status" className="mt-4 text-zinc-300">Checking workspace availability…</p>
      ) : preview ? (
        <p className="mt-3 text-base leading-relaxed text-zinc-300" role="status">
          {register ? 'Hosted registration is not open yet. Preview your address below. No information is submitted or reserved.' : 'Hosted sign-in is not open yet. Try the incident demo or follow a tutorial without an account.'}
        </p>
      ) : register && !ready ? (
        <p role="status" className="mt-4 text-amber-300">All workspaces are currently allocated. Please try again later.</p>
      ) : <p className="mt-3 text-base leading-relaxed wrap-anywhere text-zinc-400">
        {challenge ? `Enter the code sent to ${details.email} within 10 minutes to create ${slug}.${domain}.` :
          register ? 'Give your team its own Opsvorn workspace. Choose the address everyone will use to sign in.' : 'Enter your organization’s subdomain. You’ll enter your password only on your team’s workspace.'}
      </p>}
      {register && !challenge && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-zinc-950 p-4 text-sm">
          <span className="wrap-anywhere">{plan.tier === 'free' ? 'Free plan' : `Team · ${plan.cycle}`} · {usd(quote.monthlyCents)}/mo estimate</span>
          <Link to={priceLink} className={textLink}>Edit plan</Link>
        </div>
      )}
      {hosting && (register ? preview || ready : !preview) && <form onSubmit={submit} className="mt-6 space-y-4 text-sm font-semibold">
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
              {slug && <p role="status" className="mt-2 font-normal wrap-anywhere text-zinc-400">{slugError(slug) ?? workspaceOrigin(root, slug)}</p>}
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
      </form>}
      {preview || hosting === null ? (
        <div className="mt-6 flex flex-col items-start gap-4">
          <Link className={primary} to="/demo">Try incident demo <ArrowRight className="size-4 shrink-0" /></Link>
          <Link className={textLink} to="/docs/workspace">Workspace setup guide <ArrowRight className="size-4 shrink-0" /></Link>
        </div>
      ) : hosting && <Link className={clsx(textLink, 'mt-6')} to={register ? '/login' : '/signup'}>{register ? 'Already have a workspace? Log in' : 'Create an organization'} <ArrowRight className="size-4 shrink-0" /></Link>}
    </section>
  );
}
