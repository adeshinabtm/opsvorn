import { clsx } from 'clsx';
import {
  ArrowDown, ArrowRight, ArrowUpRight, BellRing, Check, ChevronDown, CircleCheck, CirclePlay, Flame,
  Layers, Menu, MessageSquare, MessagesSquare, PhoneCall, RadioTower, RotateCcw, Server, Webhook, X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { Logo, Wordmark } from '../components/Logo';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useDocumentTitle } from '../lib/hooks';
import { guides, navigation, pageTitles } from './site/content';
import { eyebrow, primary, SitePage, wrap } from './site/Pages';

const integrations = [
  { icon: MessageSquare, name: 'Slack' },
  { icon: MessagesSquare, name: 'Teams' },
  { icon: PhoneCall, name: 'Twilio' },
  { icon: Flame, name: 'Prometheus' },
  { icon: Layers, name: 'Grafana' },
  { icon: Webhook, name: 'Webhooks' },
];

const questions = [
  ['Where does Opsvorn run?', 'Opsvorn is self-hosted. The web app, monitoring engine and API run together. Start with the embedded database or connect your own PostgreSQL server.'],
  ['What happens if nobody answers a page?', 'The escalation policy sets how long to wait and who to contact next. An acknowledgment stops escalation. When the monitor recovers, it can resolve the alert automatically.'],
  ['Can Opsvorn call the engineer on duty?', 'Yes. For personal paging, configure Twilio, a sending number, HTTPS callbacks and verified contacts. Press 4 to acknowledge or 8 to escalate. Telnyx and Plivo also support outbound voice and SMS channels, without keypad actions.'],
  ['Can we bring our existing on-call setup?', 'Yes. An admin can preview PagerDuty, Datadog, Opsgenie or portable JSON exports, map responders and review coverage before importing. Existing schedules are never overwritten.'],
  ['Can we get notified about CVEs?', 'Yes. Follow published CVE notices in your workspace’s advisory catalog by severity and keyword. Send them to email, SMS, chat or webhooks. A notice does not mean your system is affected.'],
  ['What can customers see during an incident?', 'You choose which service components and updates appear on each status page. Internal notes and responder activity stay in the workspace. Status pages can also be restricted to a team.'],
];

const steps = [
  { state: 'Triggered', time: '14:05', icon: BellRing, title: 'Alex paged for checkout', text: 'The backup is next if Alex doesn’t respond in five minutes.', action: 'Acknowledge alert', tone: 'bg-rose-500/10 text-rose-300' },
  { state: 'Acknowledged', time: '14:06', icon: Check, title: 'Alex acknowledged the alert', text: 'Escalation stopped. Share the outage with customers.', action: 'Publish incident', tone: 'bg-amber-500/10 text-amber-300' },
  { state: 'Monitoring', time: '14:12', icon: RadioTower, title: 'Status page updated', text: 'The API is responding again. Confirm the recovery.', action: 'Resolve incident', tone: 'bg-sky-500/10 text-sky-300' },
  { state: 'Resolved', time: '14:15', icon: CircleCheck, title: 'All systems operational', text: 'The alert is closed and customers can see the resolution.', action: 'Replay demo', tone: 'bg-emerald-500/10 text-emerald-300' },
];

function Navigation({ entry, label, home, path }: { entry: string; label: string; home: string; path: string }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) menu.current?.querySelector('a')?.focus({ preventScroll: true });
  }, [open]);
  return (
    <header
      className="sticky top-0 z-20 border-b border-zinc-800/75 bg-zinc-900/95 backdrop-blur-lg"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          setOpen(false);
          toggle.current?.focus();
        }
      }}
    >
      <div className={clsx(wrap, 'flex h-16 items-center justify-between gap-2 max-[370px]:px-3 lg:h-20')}>
        <Link to={`${home}#home`} onClick={() => setOpen(false)} className="focus-ring min-w-0 rounded-lg" aria-label="Opsvorn home">
          <Wordmark className="h-auto w-28 sm:w-36" />
        </Link>
        <nav
          ref={menu}
          id="product-nav"
          aria-label="Product"
          className={clsx('gap-1 text-sm font-medium text-zinc-300 lg:flex lg:items-center lg:gap-6 xl:gap-8', open ? 'max-lg:absolute max-lg:inset-x-0 max-lg:top-full max-lg:grid max-lg:max-h-[calc(100dvh-4rem)] max-lg:overflow-y-auto max-lg:border-b max-lg:border-zinc-800 max-lg:bg-zinc-900 max-lg:p-5 max-lg:shadow-lg' : 'hidden')}
        >
          <Link to={`${home}#platform`} onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 hover:text-accent-300">Platform</Link>
          {navigation.map(([name, href]) => (
            <Link key={href} to={href} aria-current={path === href || path.startsWith(`${href}/`) ? 'page' : undefined} onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 hover:text-accent-300 aria-[current=page]:text-accent-300">{name}</Link>
          ))}
          <Link to={`${home}#demo`} onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 lg:hidden">Incident demo</Link>
          <Link to={`${home}#faq`} onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 lg:hidden">FAQ</Link>
        </nav>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-5">
          <ThemeSwitcher compact />
          <Link to={entry} onClick={() => setOpen(false)} className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-zinc-50 px-2.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 sm:px-4 sm:py-2.5 sm:text-sm">
            {label} <ArrowUpRight className="hidden size-4 sm:block" />
          </Link>
          <button ref={toggle} type="button" aria-controls="product-nav" aria-expanded={open} aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen(!open)} className="focus-ring grid size-9 cursor-pointer place-items-center rounded-lg text-zinc-100 lg:hidden">
            {open ? <X className="size-5" /> : <Menu className="size-5" />}
          </button>
        </div>
      </div>
    </header>
  );
}

function SignalArt() {
  return (
    <svg aria-hidden="true" viewBox="0 0 820 680" fill="none" className="pointer-events-none absolute top-1/2 left-1/2 w-[156%] max-w-none -translate-1/2">
      <defs>
        <linearGradient id="signal" x1="0" y1="1" x2="1" y2="0">
          <stop stopColor="#ff2754" />
          <stop offset=".52" stopColor="#ff5424" />
          <stop offset="1" stopColor="#ffb126" />
        </linearGradient>
      </defs>
      <g stroke="url(#signal)" strokeWidth="1.4">
        {Array.from({ length: 35 }, (_, i) => (
          <rect key={i} x={142 - i * 1.2} y={100 + i * 2.1} width={565 + i * 3.7} height={470 - i * 1.4} rx={98 + i * 2.8} transform={`rotate(${-44 + i * 0.85} 420 340)`} opacity={0.32 + i * 0.012} />
        ))}
      </g>
    </svg>
  );
}

function ResponseChart({ recovered }: { recovered: boolean }) {
  const path = 'M0 96 13 93 27 95 43 91 63 96 77 94 89 95 102 89 118 95 134 93 152 96 168 88 182 94 195 91 209 96 223 93 236 95 248 84 261 90 273 68 282 75 295 26 304 34 314 16 326 25 339 20 351 36 363 17 375 26 388 15';
  const end = recovered ? ' 401 34 412 82 425 94 439 90 458 95 473 92 480 94' : ' 401 22 412 12 425 25 439 17 458 22 473 11 480 15';
  return (
    <div className="my-5 rounded-xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 sm:px-4">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-zinc-400">
        <span>Response time</span>
        <span className={clsx('font-mono text-sm font-semibold', recovered ? 'text-emerald-300' : 'text-rose-300')}>{recovered ? '184 ms' : '2,410 ms'}</span>
      </div>
      <svg viewBox="0 0 480 112" preserveAspectRatio="none" className="my-1.5 h-24 w-full overflow-visible sm:h-28" role="img" aria-label={recovered ? 'Response time returned to normal after a spike' : 'Response time climbed above the one second threshold'}>
        <defs>
          <linearGradient id="latency-area" x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="#ff641b" stopOpacity=".29" />
            <stop offset="1" stopColor="#ff641b" stopOpacity=".015" />
          </linearGradient>
        </defs>
        {[16, 61, 106].map((y) => <path key={y} d={`M0 ${y}H480`} stroke="var(--color-zinc-800)" />)}
        <path d="M0 67H480" stroke="var(--color-rose-400)" strokeDasharray="4 5" opacity=".7" />
        <path d={path + end + 'V112H0Z'} fill="url(#latency-area)" />
        <path d={path + end} stroke="var(--color-orange-400)" fill="none" strokeLinejoin="round" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        <circle cx="478" cy={recovered ? 94 : 15} r="4.5" fill={recovered ? 'var(--color-emerald-400)' : 'var(--color-orange-400)'} />
      </svg>
      <div className="flex justify-between font-mono text-[11px] text-zinc-500"><span>15 min ago</span><span>10 min</span><span>5 min</span><span>Now</span></div>
    </div>
  );
}

function IncidentDemo() {
  const [step, setStep] = useState(0);
  const current = steps[step];
  const recovered = step >= 2;
  return (
    <section id="demo" aria-label="Interactive incident demo" className="relative isolate mx-auto w-full max-w-[524px] scroll-mt-24 lg:mr-0">
      <SignalArt />
      <div className="relative rounded-[22px] border border-zinc-800 bg-zinc-900 p-4 shadow-(--panel-shadow) sm:p-7">
        <div className="mb-5 flex items-center justify-between border-b border-zinc-800 pb-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-200"><Logo className="size-5" /> Incident demo</div>
          <div className="flex gap-1" aria-label={`Step ${step + 1} of ${steps.length}`} role="img">
            {steps.map(({ state }, i) => <span key={state} className={clsx('h-1 w-5 rounded-full', i <= step ? 'bg-accent-400' : 'bg-zinc-800')} />)}
          </div>
        </div>
        <div aria-live="polite" aria-atomic="true">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-semibold tracking-tight sm:text-2xl">Checkout API</h2>
            <span className={clsx('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold', current.tone)}>
              <span className="size-1.5 rounded-full bg-current" />{current.state}
            </span>
          </div>
          <div className="mt-1 font-mono text-xs text-zinc-500">GET /checkout <span className="mx-1.5">·</span> {recovered ? 'HTTP 200' : 'HTTP 503'}</div>
          <ResponseChart recovered={recovered} />
          <div className="flex min-h-[64px] items-start gap-3">
            <span className={clsx('grid size-10 shrink-0 place-items-center rounded-xl', current.tone)}><current.icon className="size-5" /></span>
            <div className="min-w-0 grow">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <h3 className="text-sm font-semibold">{current.title}</h3>
                <span className="font-mono text-[11px] text-zinc-500">{current.time} UTC</span>
              </div>
              <p className="mt-1 text-[13px] leading-5 text-zinc-400">{current.text}</p>
            </div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
          <span className="text-xs text-zinc-500">Sample data only</span>
          <button type="button" onClick={() => setStep((step + 1) % steps.length)} className="focus-ring inline-flex h-10 cursor-pointer items-center gap-2 rounded-lg bg-zinc-50 px-4 text-sm font-semibold text-zinc-950 hover:bg-zinc-200">
            {current.action}{step === steps.length - 1 ? <RotateCcw className="size-4" /> : <ArrowRight className="size-4" />}
          </button>
        </div>
      </div>
    </section>
  );
}

export default function Landing({ access }: { access: 'public' | 'setup' | 'signed-in' | 'signed-out' }) {
  const { pathname, hash } = useLocation();
  const path = pathname.replace(/\/+$/, '') || '/';
  useDocumentTitle(pageTitles[path] ?? 'Page not found');
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [hash, path]);
  const standalone = access === 'public';
  const signedIn = access === 'signed-in';
  const setupRequired = access === 'setup';
  const home = signedIn ? '/welcome' : '/';
  const entry = signedIn ? '/' : '/login';
  const label = signedIn ? 'Open app' : 'Log in';
  const start = (
    <Link to={standalone ? '/docs' : setupRequired ? '/setup' : signedIn ? '/' : '/monitors/new'} className={primary}>
      {standalone ? 'Get started' : setupRequired ? 'Create workspace' : signedIn ? 'Open workspace' : 'Start monitoring'} <ArrowRight className="size-[18px]" />
    </Link>
  );
  return (
    <div id="home" className="flex min-h-full flex-col bg-zinc-900 text-zinc-50">
      <Navigation entry={entry} label={label} home={home} path={path} />
      {path !== '/' && path !== '/welcome' ? (
        <main className="flex-1 bg-linear-to-b from-zinc-950 to-zinc-900">
          <div className={clsx(wrap, 'py-12 sm:py-20')}>
            <SitePage key={path} path={path} entry={entry} label={label} home={home} standalone={standalone} />
          </div>
        </main>
      ) : (
      <main>
        <section className="relative isolate overflow-hidden bg-linear-to-b from-zinc-900 to-zinc-950">
          <div aria-hidden className="absolute top-1/2 right-[-10%] -z-10 h-[90%] w-3/5 -translate-y-1/2 rounded-full bg-orange-500/10 blur-[120px]" />
          <div className={clsx(wrap, 'grid items-center gap-14 py-14 sm:py-20 lg:grid-cols-[1.05fr_1fr] lg:gap-12 lg:py-24')}>
            <div className="relative z-10 mx-auto max-w-xl text-center lg:mx-0 lg:text-left">
              <div className={clsx(eyebrow, 'inline-flex items-center gap-3')}><span className="h-0.5 w-6 bg-accent-400" />Monitoring &amp; on-call</div>
              <h1 className="mt-6 text-[clamp(2.3rem,10.5vw,4.65rem)] leading-[1.06] font-bold tracking-[-0.045em] [word-spacing:0.035em] lg:text-[clamp(3.4rem,5.35vw,4.75rem)]">
                From first signal{' '}<br />
                <span className="bg-linear-to-r from-orange-400 to-rose-400 bg-clip-text text-transparent">to all clear.</span>
              </h1>
              <p className="mx-auto mt-6 max-w-[29rem] text-lg leading-relaxed text-zinc-300 lg:mx-0 lg:text-[19px]">
                Opsvorn checks your services, pages the engineer on call, and keeps customers updated while your team restores service.
              </p>
              <div className="mt-8 flex flex-wrap items-center justify-center gap-3 lg:justify-start">
                {start}
                <a href={standalone ? '#demo' : '#platform'} className="focus-ring inline-flex h-12 items-center justify-center gap-2.5 rounded-lg border border-zinc-700 bg-zinc-900 px-5 text-[15px] font-semibold hover:border-zinc-500">
                  {standalone ? <>Try incident demo <CirclePlay className="size-[18px]" /></> : <>Explore platform <ArrowDown className="size-4" /></>}
                </a>
              </div>
              <p className="mt-5 inline-flex items-center gap-2 text-[13px] font-medium text-zinc-500"><Server className="size-4" />Self-hosted with PostgreSQL</p>
            </div>
            <IncidentDemo />
          </div>
        </section>

        <section id="integrations" aria-label="Integrations" className="scroll-mt-20 border-y border-zinc-800">
          <div className={clsx(wrap, 'flex flex-col items-center gap-6 py-9 lg:flex-row lg:gap-10')}>
            <p className="shrink-0 font-mono text-xs font-medium tracking-widest text-zinc-500 uppercase">Works with</p>
            <ul className="grid w-full grid-cols-2 gap-x-5 gap-y-6 sm:grid-cols-3 lg:flex lg:justify-between">
              {integrations.map(({ icon: Icon, name }) => (
                <li key={name} className="flex items-center justify-center gap-2 text-base font-semibold tracking-tight text-zinc-300 sm:text-lg"><Icon className="size-5" />{name}</li>
              ))}
            </ul>
          </div>
        </section>

        <section id="platform" className={clsx(wrap, 'scroll-mt-16 py-16 sm:py-24')}>
          <p className={eyebrow}>The platform</p>
          <h2 className="mt-4 text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">Monitor services. Manage incidents.</h2>
          <div className="mt-10 grid gap-px overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-800 sm:grid-cols-2 lg:grid-cols-3">
            {guides.map(({ title, summary, href, slug, icon: Icon }) => (
              <Link key={href} to={standalone ? `/docs/${slug}` : href} className="group relative bg-zinc-900 p-6 transition-colors hover:bg-zinc-950 focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-400 lg:p-8">
                <div className="flex items-center justify-between"><Icon className="size-7 text-accent-400" /><ArrowUpRight className="size-5 text-zinc-600 group-hover:text-accent-300" /></div>
                <h3 className="mt-6 text-xl font-semibold tracking-tight">{title}</h3>
                <p className="mt-2 text-[15px] leading-relaxed text-zinc-400">{summary}</p>
              </Link>
            ))}
          </div>
        </section>

        <section id="faq" className="scroll-mt-16 border-y border-zinc-800 bg-zinc-950">
          <div className={clsx(wrap, 'grid gap-8 py-16 sm:py-20 lg:grid-cols-[2fr_3fr] lg:gap-16')}>
            <div>
              <p className={eyebrow}>FAQ</p>
              <h2 className="mt-4 text-4xl font-semibold tracking-[-0.045em] sm:text-5xl">Before you start</h2>
              <div className="mt-7">{start}</div>
            </div>
            <div className="divide-y divide-zinc-800">
              {questions.map(([question, answer]) => (
                <details key={question} className="group">
                  <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-4 rounded py-5 text-lg font-semibold tracking-tight [&::-webkit-details-marker]:hidden">
                    {question}<ChevronDown className="size-5 shrink-0 text-zinc-400 group-open:rotate-180" />
                  </summary>
                  <p className="max-w-prose pr-6 pb-6 text-base leading-relaxed text-zinc-300">{answer}</p>
                </details>
              ))}
            </div>
          </div>
        </section>
      </main>
      )}
      <footer className="border-t border-zinc-800">
        <div className={clsx(wrap, 'flex flex-wrap items-center justify-between gap-6 py-9')}>
          <Link className="focus-ring rounded-lg" to={`${home}#home`}><Wordmark className="h-auto w-32" /></Link>
          <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-4 text-sm text-zinc-400">
            {navigation.map(([name, href]) => <Link key={href} to={href} className="focus-ring rounded hover:text-accent-300">{name}</Link>)}
            <Link to={`${home}#integrations`} className="focus-ring rounded hover:text-accent-300">Integrations</Link>
            <Link to={`${home}#faq`} className="focus-ring rounded hover:text-accent-300">FAQ</Link>
          </nav>
          <Link to={entry} className="focus-ring inline-flex items-center gap-2 rounded text-sm font-semibold text-zinc-300 hover:text-accent-300">{label} <ArrowUpRight className="size-4" /></Link>
        </div>
      </footer>
    </div>
  );
}
