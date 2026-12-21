import { clsx } from 'clsx';
import {
  Activity, ArrowDown, ArrowLeft, ArrowRight, ArrowUpRight, BellRing, Check, ChevronDown, CircleCheck, CirclePlay, Cloud,
  CloudCog, CloudLightning, GitBranch, Menu, MessageSquare, MessagesSquare, RadioTower, RotateCcw,
  ScrollText, Server, Waypoints, X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { Link, useLocation } from 'react-router';
import { Logo, Wordmark } from '../components/Logo';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useDocumentTitle } from '../lib/hooks';
import { guides, navigation, pageTitles } from './site/content';
import { useHosting, usePricingSignup } from './site/Hosted';
import { SitePage } from './site/Pages';
import { eyebrow, primary, textLink, wrap } from './site/layout';

const integrations = [
  { icon: Cloud, name: 'AWS' },
  { icon: CloudLightning, name: 'Azure' },
  { icon: CloudCog, name: 'Google Cloud' },
  { icon: Waypoints, name: 'OpenTelemetry' },
  { icon: MessageSquare, name: 'Slack' },
  { icon: MessagesSquare, name: 'Teams' },
];

const questions = [
  ['Where does Opsvorn run?', 'Opsvorn hosts your organization at its own address, like northstar.opsvorn.com. Your team signs in there and sends data to that workspace. You do not have to operate an Opsvorn server.'],
  ['How do I connect my cloud?', 'Run Opsvorn Agent beside your application on AWS, Azure, Google Cloud or another host. Forward application logs, events, metrics and OpenTelemetry traces. You can also connect provider-native services under Data sources.'],
  ['What happens if nobody answers a page?', 'The escalation policy sets how long to wait and who to contact next. An acknowledgment stops escalation. When the monitor recovers, it can resolve the alert automatically.'],
  ['Can Opsvorn call the engineer on duty?', 'Yes. For personal paging, configure Twilio, a sending number, HTTPS callbacks and verified contacts. Press 4 to acknowledge or 8 to escalate. Telnyx and Plivo also support outbound voice and SMS channels, without keypad actions.'],
  ['Can we bring our existing on-call setup?', 'Yes. An admin can preview an export from your existing provider, map responders and review coverage before importing. Existing schedules are never overwritten.'],
  ['Can we get notified about CVEs?', 'Yes. Follow published CVE notices in your workspace’s advisory catalog by severity and keyword. Send them to email, SMS, chat or webhooks. A notice does not mean your system is affected.'],
  ['What can customers see during an incident?', 'You choose which service components and updates appear on each status page. Internal notes and responder activity stay in the workspace. Status pages can also be restricted to a team.'],
];

const steps = [
  { state: 'Triggered', time: '14:05', icon: BellRing, title: 'Checkout is failing', text: 'You’re on call. Acknowledge the HTTP 503 alert before it goes to the backup in five minutes.', action: 'Acknowledge alert', tone: 'bg-rose-500/10 text-rose-300' },
  { state: 'Acknowledged', time: '14:06', icon: Check, title: 'Escalation stopped', text: 'Checkout is still failing. Review the draft and publish it to the sample status page.', action: 'Publish incident', tone: 'bg-amber-500/10 text-amber-300' },
  { state: 'Monitoring', time: '14:12', icon: RadioTower, title: 'Checkout is responding again', text: 'Update published. The team rolled back the release. Check for HTTP 200 and normal latency before resolving.', action: 'Resolve incident', tone: 'bg-sky-500/10 text-sky-300' },
  { state: 'Resolved', time: '14:15', icon: CircleCheck, title: 'All systems operational', text: 'You closed the incident. The final update is visible to customers and the backup was never paged.', action: 'Replay demo', tone: 'bg-emerald-500/10 text-emerald-300' },
];

const updates = [
  { time: '14:07', state: 'Investigating', message: 'Some payments are failing. We’re investigating and will update you by 14:17 UTC.' },
  { time: '14:12', state: 'Monitoring', message: 'Checkout is responding normally again. We’re monitoring payment success rates.' },
  { time: '14:15', state: 'Resolved', message: 'Checkout has recovered. If your payment did not go through, you can now try again.' },
];

// Reopening the current section should not discard the estimate or search in its URL.
function revisit(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (event.currentTarget.pathname !== location.pathname.replace(/\/+$/, '')) return;
  event.preventDefault();
  window.scrollTo(0, 0);
}

function Navigation({ entry, label, home, path, start }: { entry: string; label: string; home: string; path: string; start?: string }) {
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
      <div className={clsx(wrap, 'flex h-16 items-center justify-between gap-2 max-[370px]:px-3 lg:h-[74px]')}>
        <Link to={`${home}#home`} onClick={() => setOpen(false)} className="focus-ring min-w-0 rounded-lg" aria-label="Opsvorn home">
          <Wordmark className="h-auto w-28 lg:w-36" />
        </Link>
        <nav
          ref={menu}
          id="product-nav"
          aria-label="Product"
          className={clsx('gap-1 text-sm font-medium text-zinc-300 md:flex md:items-center md:gap-2.5 lg:gap-4 xl:gap-6', open ? 'max-md:absolute max-md:inset-x-0 max-md:top-full max-md:grid max-md:max-h-[calc(100dvh-4rem)] max-md:overflow-y-auto max-md:border-b max-md:border-zinc-800 max-md:bg-zinc-900 max-md:p-5 max-md:shadow-lg' : 'hidden')}
        >
          <Link to={`${home}#platform`} onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 hover:text-accent-300">Platform</Link>
          {navigation.map(([name, href]) => (
            <Link key={href} to={href} aria-current={path === href || path.startsWith(`${href}/`) ? 'page' : undefined} onClick={(event) => { setOpen(false); revisit(event); }} className="focus-ring rounded py-2.5 hover:text-accent-300 aria-[current=page]:text-accent-300">{name}</Link>
          ))}
          <Link to="/demo" onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 md:hidden">Incident demo</Link>
          <Link to={`${home}#faq`} onClick={() => setOpen(false)} className="focus-ring rounded py-2.5 md:hidden">FAQ</Link>
        </nav>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-4">
          <ThemeSwitcher compact />
          <Link to={entry} onClick={() => setOpen(false)} className="focus-ring rounded-lg px-1 py-2 text-xs font-semibold hover:text-accent-300 sm:text-sm">
            {label}
          </Link>
          {start && <Link to={start} onClick={() => setOpen(false)} className="focus-ring hidden items-center gap-2 rounded-lg bg-zinc-50 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-zinc-200 sm:inline-flex md:hidden lg:inline-flex">Get started <ArrowRight className="size-4" /></Link>}
          <button ref={toggle} type="button" aria-controls="product-nav" aria-expanded={open} aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen(!open)} className="focus-ring grid size-9 cursor-pointer place-items-center rounded-lg text-zinc-100 md:hidden">
            {open ? <X className="size-5" /> : <Menu className="size-5" />}
          </button>
        </div>
      </div>
    </header>
  );
}

function SignalArt() {
  return (
    <svg aria-hidden="true" viewBox="0 0 1600 720" fill="none" preserveAspectRatio="none" className="pointer-events-none absolute inset-x-0 top-8 -z-10 h-[680px] w-full max-sm:opacity-40">
      <defs>
        <linearGradient id="signal" x1="0" x2="1" y1="0" y2="0">
          <stop stopColor="#ff2754" />
          <stop offset=".14" stopColor="#ff6925" />
          <stop offset=".33" stopColor="#ffb228" stopOpacity=".1" />
          <stop offset=".66" stopColor="#ffc436" stopOpacity=".1" />
          <stop offset=".84" stopColor="#ff8730" />
          <stop offset="1" stopColor="#ff2754" />
        </linearGradient>
      </defs>
      <g stroke="url(#signal)" strokeWidth="1.2">
        {Array.from({ length: 52 }, (_, i) => (
          <path key={i} opacity={0.72 - i * 0.009} d={`M-25 ${137 + 6 * i} C135 ${115 + 10 * i} 180 ${655 - 6 * i} 505 ${495 + i * 2} S980 ${355 + i * 9} 1160 ${519 - 2 * i} S1440 ${74 + i * 11} 1625 ${152 + 5 * i}`} />
        ))}
      </g>
    </svg>
  );
}

function ResponseChart({ recovered }: { recovered: boolean }) {
  const path = 'M0 96 13 93 27 95 43 91 63 96 77 94 89 95 102 89 118 95 134 93 152 96 168 88 182 94 195 91 209 96 223 93 236 95 248 84 261 90 273 68 282 75 295 26 304 34 314 16 326 25 339 20 351 36 363 17 375 26 388 15';
  const end = recovered ? ' 401 34 412 82 425 94 439 90 458 95 473 92 480 94' : ' 401 22 412 12 425 25 439 17 458 22 473 11 480 15';
  return (
    <div className="pt-4">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-zinc-400">
        <span>Response time · p95</span>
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
        <path d="M229 0V112" stroke="var(--color-zinc-500)" strokeDasharray="3 4" />
        <circle cx="229" cy="12" r="4" fill="var(--color-zinc-500)" />
        <path d={path + end + 'V112H0Z'} fill="url(#latency-area)" />
        <path d={path + end} stroke="var(--color-orange-400)" fill="none" strokeLinejoin="round" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        <circle cx="478" cy={recovered ? 94 : 15} r="4.5" fill={recovered ? 'var(--color-emerald-400)' : 'var(--color-orange-400)'} />
      </svg>
      <div className="flex justify-between font-mono text-[11px] text-zinc-500"><span>15 min ago</span><span>10 min</span><span>5 min</span><span>Now</span></div>
    </div>
  );
}

const signals = [['Metrics', Activity], ['Logs', ScrollText], ['Traces', Waypoints], ['Events', GitBranch]] as const;

function SignalView({ active, recovered }: { active: string; recovered: boolean }) {
  if (active === 'Metrics') return <ResponseChart recovered={recovered} />;
  if (active === 'Traces') return (
    <div className="space-y-4 pt-5 font-mono text-xs text-zinc-300">
      {[
        { label: 'POST /checkout', at: 0, width: 100, time: recovered ? 184 : 2410 },
        { label: 'cart.read', at: 3, width: 10, time: 24 },
        { label: 'payment.auth', at: 13, width: recovered ? 38 : 83, time: recovered ? 96 : 2304 },
        { label: 'order.update', at: recovered ? 53 : 96, width: 4, time: 8 },
      ].map((r) => (
        <div key={r.label} className="grid grid-cols-[minmax(0,1fr)_1fr_auto] items-center gap-2 sm:grid-cols-[120px_1fr_70px]">
          <span className="truncate" title={r.label}>{r.label}</span>
          <div className="rounded bg-zinc-800/60"><div className={clsx('h-3 rounded-sm', r.label === 'payment.auth' && !recovered ? 'bg-rose-400' : 'bg-accent-400')} style={{ marginLeft: `${r.at}%`, width: `${r.width}%` }} /></div>
          <span className="text-right">{r.time} ms</span>
        </div>
      ))}
    </div>
  );
  const rows = active === 'Logs' ? [
    ['14:03:10', 'INFO', 'checkout · new release v2.9.0'],
    ['14:04:02', 'WARN', 'payment.auth · retry 1 of 2'],
    ['14:05:00', 'ERROR', 'payment.auth · deadline exceeded'],
    recovered ? ['14:12:00', 'INFO', 'POST /checkout 200 · 184 ms'] : ['14:05:02', 'ERROR', 'POST /checkout 503 · 2410 ms'],
  ] : [
    ['14:03', 'Deploy', 'Released checkout v2.9.0'],
    ['14:04', 'Monitor', 'Latency crossed 1 second'],
    ['14:05', 'Page', 'On-call engineer notified'],
    ...(recovered ? [['14:12', 'Rollback', 'Checkout recovered on v2.8.9']] : []),
  ];
  return (
    <div className="divide-y divide-zinc-800 pt-2 font-mono text-[11px] sm:text-xs">
      {rows.map(([at, level, body]) => (
        <div key={at} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5">
          <span className="text-zinc-500">{at}</span>
          <span className={clsx('w-16 font-semibold', level === 'ERROR' ? 'text-rose-300' : 'text-accent-300')}>{level}</span>
          <span className="wrap-anywhere text-zinc-200">{body}</span>
        </div>
      ))}
    </div>
  );
}

function IncidentDemo({ guided = false }: { guided?: boolean }) {
  const [step, setStep] = useState(0);
  const [active, setActive] = useState('Metrics');
  const action = useRef<HTMLButtonElement>(null);
  const current = steps[step];
  const recovered = step >= 2;
  useEffect(() => {
    if (!guided) return;
    if (step === 0) action.current?.focus({ preventScroll: true });
    action.current?.scrollIntoView({ block: 'nearest' });
  }, [guided, step]);

  function advance() {
    if (step === steps.length - 1) {
      setStep(0);
      setActive('Metrics');
    } else {
      setStep(step + 1);
    }
  }

  return (
    <section id="demo" aria-label="Interactive incident demo" className="relative mx-auto w-full max-w-[1080px] scroll-mt-24 rounded-[26px] border border-orange-400/30 bg-linear-to-br from-orange-400/25 via-zinc-900/70 to-rose-400/25 p-1.5 shadow-[0_32px_90px_-34px_rgba(123,43,23,0.38)] backdrop-blur-md sm:p-2.5">
      <div className="overflow-hidden rounded-[18px] border border-zinc-800 bg-zinc-900">
        {!guided && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/70 px-4 py-3.5 text-xs font-medium sm:px-6">
          <div className="flex items-center gap-2 text-zinc-300 sm:gap-3"><Logo className="size-5" />Northstar <span className="text-zinc-500">/</span> Production</div>
          <Link className={textLink} to="/demo"><CirclePlay className="size-4" /> Guided demo <span className="font-normal text-zinc-400">· Sample data only</span></Link>
        </div>}
        <div className="grid grid-cols-1 lg:grid-cols-[1.75fr_1fr]">
          <div className={clsx('min-w-0 p-4 sm:px-7 sm:py-6', guided && 'max-lg:order-last')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xl font-semibold tracking-tight">Checkout API</h2>
              <div className="font-mono text-xs text-zinc-400">POST /checkout <span className="mx-1">·</span> {recovered ? 'HTTP 200' : 'HTTP 503'}</div>
            </div>
            <div className="mt-3 flex flex-wrap justify-between gap-1 border-b border-zinc-800 sm:justify-start sm:gap-5" role="group" aria-label="Explore sample signals">
              {signals.map(([name, Icon]) => (
                <button key={name} type="button" aria-pressed={active === name} onClick={() => setActive(name)}
                  className="focus-ring -mb-px flex cursor-pointer items-center gap-1.5 border-b-2 border-transparent py-3 text-xs font-semibold text-zinc-400 hover:text-zinc-100 aria-pressed:border-accent-400 aria-pressed:text-accent-300 sm:text-sm">
                  <Icon className="hidden size-4 sm:block" />{name}
                </button>
              ))}
            </div>
            <div className="min-h-44 sm:min-h-48"><SignalView active={active} recovered={recovered} /></div>
          </div>
          <div className={clsx('flex min-w-0 flex-col border-zinc-800 bg-zinc-950/50 p-4 sm:p-6 lg:border-l', guided ? 'max-lg:border-b' : 'max-lg:border-t')}>
            <div id="incident-instructions" aria-live="polite" aria-atomic="true" className="grow">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-semibold text-zinc-400">Step {step + 1} of {steps.length}</span>
                <span className={clsx('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold', current.tone)}>
                  <span className="size-1.5 rounded-full bg-current" />{current.state}
                </span>
              </div>
              <div className="mt-4 flex items-center gap-3">
                <span className={clsx('grid size-10 shrink-0 place-items-center rounded-xl', current.tone)}><current.icon className="size-5" /></span>
                <div><h3 className="text-base font-semibold">{current.title}</h3><span className="font-mono text-[11px] text-zinc-500">INC-048 · {current.time} UTC</span></div>
              </div>
              <p className="mt-3 text-sm leading-6 text-zinc-400">{current.text}</p>
              {step === 1 && <blockquote className="mt-3 border-l-2 border-amber-400 pl-3 text-sm leading-5 text-zinc-200">{updates[0].message}</blockquote>}
            </div>
            <div className="my-4 flex gap-1.5" aria-hidden>
              {steps.map(({ state }, i) => <span key={state} className={clsx('h-1 flex-1 rounded-full', i <= step ? 'bg-accent-400' : 'bg-zinc-800')} />)}
            </div>
            <button ref={action} type="button" aria-describedby="incident-instructions" onClick={advance} className={clsx('focus-ring inline-flex min-h-11 scroll-mt-20 scroll-mb-4 cursor-pointer items-center justify-center gap-2 rounded-lg px-4 text-sm font-semibold', guided ? 'bg-accent-600 text-white hover:bg-accent-700' : 'bg-zinc-50 text-zinc-950 hover:bg-zinc-200')}>
              {current.action}{step === steps.length - 1 ? <RotateCcw className="size-4" /> : <ArrowRight className="size-4" />}
            </button>
          </div>
        </div>
        {guided && (
          <section className="border-t border-zinc-800 p-4 sm:px-7 sm:py-6" aria-label="Sample status page">
            <h2 className="flex items-center gap-2 text-base font-semibold"><RadioTower className="size-5 text-accent-300" /> What customers see</h2>
            {step < 2 ? (
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">No update yet. {step === 0 ? 'Only the on-call team can see this alert.' : 'The acknowledgment stays private. Only the published update will appear here.'}</p>
            ) : (
              <ol className="mt-3 space-y-3">
                {updates.slice(0, step).map(({ time, state, message }) => (
                  <li key={time} className="grid items-baseline gap-x-4 gap-y-1 text-sm leading-relaxed sm:grid-cols-[5rem_7rem_1fr]">
                    <span className="font-mono text-xs text-zinc-400">{time} UTC</span>
                    <strong>{state}</strong>
                    <p className="text-zinc-300">{message}</p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
    </section>
  );
}

function DemoPage({ home }: { home: string }) {
  return (
    <main className="flex-1 bg-linear-to-b from-zinc-950 to-zinc-900">
      <div className={clsx(wrap, 'py-5 sm:py-9')}>
        <div className="mx-auto mb-5 max-w-[1080px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-2xl font-bold tracking-tight sm:text-4xl">Incident demo</h1>
            <Link to={home} className={textLink}><ArrowLeft className="size-4" /> Exit demo</Link>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-zinc-300 sm:text-base">Northstar checkout · Sample data only. No messages are sent.</p>
        </div>
        <IncidentDemo guided />
        <nav aria-label="Demo tutorials" className="relative mx-auto mt-6 flex max-w-[1080px] flex-wrap justify-between gap-4">
          <Link to="/docs/incident-demo" className={textLink}>Read the walkthrough <ArrowRight className="size-4" /></Link>
          <Link to="/docs/incidents" className={textLink}>Set up a real status page <ArrowRight className="size-4" /></Link>
        </nav>
      </div>
    </main>
  );
}

function PlatformArt({ slug }: { slug: string }) {
  return (
    <div aria-hidden className="relative mb-6 grid h-40 place-items-center overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
      <div className="absolute inset-0 bg-[radial-gradient(var(--color-zinc-700)_0.7px,transparent_0.7px)] bg-size-[12px_12px] opacity-60" />
      <svg viewBox="0 0 300 130" fill="none" className="relative h-full w-full transition-transform duration-300 group-hover:scale-[1.035]">
        {slug === 'agent' ? (
          <>
            {[[-75, -34], [-89, 9], [-56, 39], [69, 35], [98, -4], [53, -41]].map(([dx, dy], i) => (
              <g key={i} stroke="var(--color-accent-400)">
                <path d={`M150 65 Q${150 + dx} 65 ${150 + dx} ${65 + dy}`} strokeDasharray="4 4" />
                <rect x={138 + dx} y={53 + dy} width="24" height="24" rx="6" fill="var(--color-zinc-900)" />
                <circle cx={150 + dx} cy={65 + dy} r="4" fill="var(--color-orange-400)" />
              </g>
            ))}
            <image href="/opsvorn-mark.svg" x="124" y="39" width="52" height="52" />
          </>
        ) : slug === 'telemetry-monitors' ? (
          <>
            <path d="M15 54H285" stroke="var(--color-rose-400)" strokeDasharray="5 5" />
            <path d="M15 88L40 91L55 80L64 87L88 83L100 84L128 43L145 72L165 33L181 42L201 22L225 87L241 84L260 87L285 81" stroke="var(--color-accent-400)" strokeWidth="3" strokeLinejoin="round" />
            <circle cx="201" cy="22" r="14" fill="#ff5731" opacity=".2" /><circle cx="201" cy="22" r="5" fill="#ff5731" />
          </>
        ) : (
          <>
            <rect x="36" y="13" width="228" height="104" rx="10" stroke="var(--color-zinc-700)" fill="var(--color-zinc-900)" />
            {[22, 42, 32, 58, 47, 35, 66, 60, 40, 50, 76].map((h, i) => <rect key={i} x={54 + i * 10} y={103 - h} width="6" height={h} rx="2" fill="var(--color-accent-400)" opacity={0.4 + 0.05 * i} />)}
            {Array.from({ length: 36 }, (_, i) => <rect key={i} x={179 + i % 6 * 12} y={29 + Math.floor(i / 6) * 12} rx="2" width="9" height="9" fill="var(--color-rose-400)" opacity={0.15 + (i * 7 % 13) * 0.065} />)}
          </>
        )}
      </svg>
    </div>
  );
}

export default function Landing({ access }: { access: 'public' | 'setup' | 'signed-in' | 'signed-out' }) {
  const { pathname, hash, key } = useLocation();
  const path = pathname.replace(/\/+$/, '') || '/';
  useDocumentTitle(pageTitles[path] ?? 'Page not found');
  const legacyDemo = hash === '#demo' && (path === '/' || path === '/welcome');
  useEffect(() => {
    // A document navigation ends native fragment scrolling before the first action takes focus.
    if (legacyDemo) location.replace('/demo');
  }, [legacyDemo]);
  // Repeated fragment links get a new key. Editing a search or an estimate must not move the page.
  const scrollKey = hash || path === '/demo' ? key : '';
  useLayoutEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [hash, path, scrollKey]);
  const standalone = access === 'public';
  const hosting = useHosting(standalone);
  const pricingSignup = usePricingSignup();
  const publicStart = path === '/pricing' ? pricingSignup
    : hosting?.mode === 'preview' ? (path === '/docs' ? '/docs/incident-demo' : '/docs') : '/signup';
  const signedIn = access === 'signed-in';
  const setupRequired = access === 'setup';
  const home = standalone || path === '/' ? '/' : '/welcome';
  const entry = signedIn ? '/' : '/login';
  const label = signedIn ? 'Open app' : 'Log in';
  const start = (
    <Link to={standalone ? publicStart : setupRequired ? '/setup' : signedIn ? '/' : '/monitors/new'} className={primary}>
      {standalone ? 'Get started' : setupRequired ? 'Create workspace' : signedIn ? 'Open workspace' : 'Start monitoring'} <ArrowRight className="size-[18px]" />
    </Link>
  );
  return (
    <div id="home" className="flex min-h-full flex-col bg-zinc-900 text-zinc-50">
      <Navigation entry={entry} label={label} home={home} path={path} start={standalone ? publicStart : undefined} />
      {path === '/demo' ? <DemoPage key={key} home={home} /> : path !== '/' && path !== '/welcome' ? (
        <main className="flex-1 bg-linear-to-b from-zinc-950 to-zinc-900">
          <div className={clsx(wrap, path === '/pricing' ? 'py-7 sm:py-10' : 'py-12 sm:py-20')}>
            <SitePage key={path} path={path} entry={entry} label={label} home={home} standalone={standalone} hosting={hosting} />
          </div>
        </main>
      ) : (
      <main>
        <section className="relative isolate overflow-hidden bg-linear-to-b from-zinc-900 to-zinc-950">
          <SignalArt />
          <div aria-hidden className="absolute top-40 -right-52 -z-20 size-[38rem] rounded-full bg-rose-500/10 blur-[110px]" />
          <div aria-hidden className="absolute top-40 -left-52 -z-20 size-[38rem] rounded-full bg-orange-500/15 blur-[110px]" />
          <div className={clsx(wrap, 'grid grid-cols-1 gap-10 pt-12 pb-14 sm:gap-12 sm:pt-14 sm:pb-20')}>
            <div className="mx-auto max-w-4xl text-center">
              <Link to="/docs/agent" className="focus-ring inline-flex items-center gap-2 rounded-full border border-accent-400/35 bg-zinc-900/90 px-3 py-1.5 text-xs font-medium text-zinc-200 shadow-xs hover:border-accent-400">
                <Server className="size-3.5 text-accent-300" /> Meet Opsvorn Agent <ArrowRight className="size-3.5 text-accent-300" />
              </Link>
              <h1 className="mt-5 text-[clamp(2.1rem,9.8vw,5.6rem)] leading-[1.01] font-bold tracking-[-0.061em] [word-spacing:0.035em]">
                From first signal{' '}<br />
                <span className="bg-linear-to-r from-orange-400 to-rose-400 bg-clip-text text-transparent">to all clear.</span>
              </h1>
              <p className="mx-auto mt-5 max-w-[40rem] text-base leading-relaxed text-balance text-zinc-300 sm:text-lg">
                See cloud metrics, logs, traces and events together. Turn a spike into a page and keep customers updated from one hosted workspace.
              </p>
              <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
                {start}
                <Link to={standalone ? '/demo' : '#platform'} className="focus-ring inline-flex h-12 items-center justify-center gap-2.5 rounded-lg border border-zinc-700 bg-zinc-900 px-5 text-[15px] font-semibold hover:border-zinc-500">
                  {standalone ? <>Try incident demo <CirclePlay className="size-[18px]" /></> : <>Explore platform <ArrowDown className="size-4" /></>}
                </Link>
              </div>
            </div>
            <IncidentDemo />
          </div>
        </section>

        <section id="integrations" aria-label="Integrations" className="scroll-mt-20 border-y border-zinc-800">
          <div className={clsx(wrap, 'flex flex-col items-center gap-6 py-9 lg:flex-row lg:gap-10')}>
            <p className="shrink-0 font-mono text-xs font-medium tracking-widest text-zinc-500 uppercase">Works with</p>
            <ul className="grid w-full grid-cols-2 gap-x-3 gap-y-6 sm:grid-cols-3 lg:flex lg:justify-between">
              {integrations.map(({ icon: Icon, name }) => (
                <li key={name} className="flex items-center justify-center gap-2 text-sm font-semibold tracking-tight text-zinc-300 sm:text-base xl:text-lg"><Icon className="size-5" />{name}</li>
              ))}
            </ul>
          </div>
        </section>

        <section id="platform" className={clsx(wrap, 'scroll-mt-16 py-16 sm:py-24')}>
          <p className={eyebrow}>Inside Opsvorn</p>
          <h2 className="mt-4 max-w-3xl text-4xl font-semibold tracking-[-0.045em] text-balance sm:text-5xl">One view across every cloud.</h2>
          <div className="mt-10 grid grid-cols-1 gap-5 lg:grid-cols-3">
            {guides.slice(0, 3).map(({ title, summary, href, slug }) => (
              <Link key={slug} to={standalone ? `/docs/${slug}` : href} className="focus-ring group rounded-2xl border border-zinc-800 p-5 hover:border-accent-400/50">
                <PlatformArt slug={slug} />
                <div className="flex items-center justify-between gap-2"><h3 className="text-xl font-semibold tracking-tight">{title}</h3><ArrowUpRight className="size-5 shrink-0 text-accent-300" /></div>
                <p className="mt-2 text-[15px] leading-relaxed text-zinc-400">{summary}</p>
              </Link>
            ))}
          </div>
          <div className="mt-8 grid grid-cols-1 gap-x-10 sm:grid-cols-2 lg:grid-cols-3">
            {guides.slice(3).map(({ title, href, slug, icon: Icon }) => (
              <Link key={slug} to={standalone ? `/docs/${slug}` : href} className="focus-ring group flex items-center gap-3 border-b border-zinc-800 py-5 hover:text-accent-300">
                <Icon className="size-5 text-zinc-400 group-hover:text-accent-300" />
                <h3 className="text-base font-semibold tracking-tight">{title}</h3>
                <ArrowUpRight className="ml-auto size-4 text-zinc-500" />
              </Link>
            ))}
          </div>
        </section>

        <section className={clsx(wrap, 'pb-16 sm:pb-24')}>
          <div className="relative isolate flex flex-wrap items-center justify-between gap-8 overflow-hidden rounded-3xl border border-accent-400/25 bg-linear-to-br from-orange-400/10 via-zinc-950 to-rose-400/10 p-7 sm:p-12">
            <div className="min-w-0">
              <p className={eyebrow}>Your organization</p>
              <h2 className="mt-4 text-3xl font-semibold tracking-[-0.04em] text-balance sm:text-4xl">Your team gets its own address.</h2>
              <p className="mt-4 text-base leading-relaxed text-zinc-300">{hosting?.mode === 'preview' ? 'Public preview: explore a sample incident and estimate costs. Registration is not open yet.' : 'We host the workspace. You choose who gets paged.'}</p>
              <Link className="focus-ring mt-5 inline-flex items-center gap-2 rounded text-sm font-semibold text-accent-300 hover:underline" to="/pricing">Estimate your monthly cost <ArrowRight className="size-4" /></Link>
            </div>
            <div className="flex min-w-0 items-center gap-3 rounded-xl border border-zinc-700 bg-zinc-900 p-4 font-mono text-xs shadow-(--panel-shadow) sm:px-6 sm:text-base">
              <Logo className="size-6 shrink-0" /><span className="wrap-anywhere"><strong className="text-accent-300">your-team</strong>.opsvorn.com</span>
            </div>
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
            {navigation.map(([name, href]) => <Link key={href} to={href} onClick={revisit} className="focus-ring rounded hover:text-accent-300">{name}</Link>)}
            <Link to={`${home}#integrations`} className="focus-ring rounded hover:text-accent-300">Integrations</Link>
            <Link to={`${home}#faq`} className="focus-ring rounded hover:text-accent-300">FAQ</Link>
          </nav>
          <Link to={entry} className="focus-ring inline-flex items-center gap-2 rounded text-sm font-semibold text-zinc-300 hover:text-accent-300">{label} <ArrowUpRight className="size-4" /></Link>
        </div>
      </footer>
    </div>
  );
}
