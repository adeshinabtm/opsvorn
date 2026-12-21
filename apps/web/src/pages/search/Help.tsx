// /search/help: how search works — qualifiers, palette prefixes, identifiers you can paste, and
// every keyboard shortcut (live from the shortcut registry, so page shortcuts show up too).
import { BookOpen, Command as CommandIcon, Keyboard, Search, type LucideIcon } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { openPalette } from '../../components/command/registry';
import { PREFIXES } from '../../components/command/Palette';
import { useSearchProviders } from '../../components/command/api';
import { Keys, shortcutSections } from '../../components/command/ShortcutsSheet';
import { useShortcuts } from '../../components/command/shortcuts';
import { PageHeader, SectionCard } from '../../components/data';
import { Button, Kbd } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';

const QUALIFIERS: Array<{ example: string; meaning: string }> = [
  { example: 'type:monitor checkout', meaning: 'Only one kind of result. Plurals and aliases work: monitors, people, status-pages, slos, runbooks.' },
  { example: 'in:service,slo payments', meaning: 'Several kinds at once, separated by commas (in: is the same as type:).' },
  { example: 'team:payments latency', meaning: 'Results that belong to a team, by handle.' },
  { example: 'team:mine', meaning: 'Results that belong to any of your teams.' },
  { example: 'is:fav', meaning: 'Only things you starred (also is:starred, is:favorite).' },
  { example: 'status:down,degraded', meaning: 'Only things in one of these states: up, down, degraded, paused, triggered, acknowledged, resolved, published…' },
  { example: 'is:open checkout', meaning: 'One state, GitHub style. Open means active incidents, firing or acknowledged alerts and open errors.' },
  { example: 'down monitors', meaning: 'A short phrase with a state and a kind works too: “show me alerts that are firing”, “open incidents”.' },
];

const MATCHERS: Array<{ example: string; finds: string }> = [
  { example: '4bf92f3577b34da6a3ce929d0e0e4736', finds: 'A trace id (32 hex characters, or a full W3C traceparent) opens the trace.' },
  { example: '00f067aa0ba902b7', finds: 'A span id (16 hex characters) from the last few hours opens its trace at that span.' },
  { example: 'req_7Hc29xLq0Pz', finds: 'A request or correlation id finds the logs that carry it (request_id, x-request-id, correlation_id…).' },
  { example: 'INC-42  ·  alert 17', finds: 'Incident and alert numbers jump straight to them; a bare number (42) finds both.' },
  { example: '10.0.4.17  ·  db-1.prod.internal', finds: 'IP addresses and hostnames find hosts, and monitors that check them.' },
  { example: 'https://shop.example.com/health', finds: 'A URL finds the monitors that check it, or offers to create one. Links to this Opsvorn open directly.' },
  { example: 'rita@example.com', finds: 'An email address finds the person, and whether they are on call.' },
  { example: '3f2b8c1e-…-9a7d', finds: 'Any id (UUID) of a monitor, service, incident, dashboard, schedule, policy, SLO, status page or person.' },
];

const PALETTE_TIPS: Array<{ keys: string; text: string }> = [
  { keys: 'mod+k', text: 'Open the palette from anywhere (/ works too, outside text fields).' },
  { keys: 'arrowdown', text: 'Move through results with ↑ and ↓, Ctrl-N and Ctrl-P, or Page Up and Page Down.' },
  { keys: 'enter', text: 'Open the selected result. Hold ⌘ (Ctrl elsewhere) to open it in a new tab.' },
  { keys: 'backspace', text: 'On an empty query, goes back from a step such as “Page someone” to the main list.' },
  { keys: 'escape', text: 'Leaves a step, then closes the palette.' },
];

export default function SearchHelp() {
  useDocumentTitle('Search help');
  const location = useLocation();

  useEffect(() => {
    const id = location.hash.slice(1);
    if (!id) return;
    // The page renders synchronously; wait a frame so the section is laid out.
    const raf = requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(raf);
  }, [location.hash]);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-5" data-testid="search-help">
      <PageHeader
        title="Search and keyboard help"
        description="Find anything in Opsvorn from one box, and get around without the mouse."
        icon={<BookOpen />}
        back={{ to: '/search', label: 'Search' }}
        actions={
          <Button icon={<Search />} onClick={() => openPalette()}>
            Open the palette
          </Button>
        }
      />
      <nav className="flex flex-wrap gap-2 text-xs" aria-label="On this page">
        {[
          ['syntax', 'Search syntax'],
          ['prefixes', 'Palette prefixes'],
          ['matchers', 'Paste an identifier'],
          ['shortcuts', 'Keyboard shortcuts'],
        ].map(([id, label]) => (
          <a key={id} href={`#${id}`} className="rounded-full border border-zinc-800 px-2.5 py-1 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200">
            {label}
          </a>
        ))}
      </nav>

      <Section id="syntax" title="Search syntax" icon={Search}>
        <p className="mb-3 text-[13px] text-zinc-400">
          Type words in any order. Every word must match a name, description, tag, owner or other field; the start of a word is enough (<Code>chec</Code> finds
          checkout), and small typos are forgiven. Results you starred, opened recently, or that belong to your teams rank higher. Add qualifiers anywhere in the query:
        </p>
        <ExampleTable rows={QUALIFIERS.map((r) => [r.example, r.meaning])} head={['Query', 'Meaning']} />
        <Kinds />
      </Section>

      <Section id="prefixes" title="Palette prefixes" icon={CommandIcon}>
        <p className="mb-3 text-[13px] text-zinc-400">Start the palette query with a character to switch what it looks for. Backspace on an empty query leaves the mode.</p>
        <ul className="divide-y divide-zinc-800/60">
          {PREFIXES.map((p) => (
            <li key={p.char} className="flex items-center gap-3 py-2 text-[13px]">
              <kbd className="flex size-6 items-center justify-center rounded border border-zinc-700 bg-zinc-800 font-mono text-xs text-zinc-200">{p.char}</kbd>
              <p.icon className="size-4 text-zinc-500" />
              <span className="w-24 font-medium text-zinc-200">{p.label}</span>
              <span className="text-zinc-400">{p.hint}</span>
              <button type="button" className="ml-auto text-xs text-accent-300 hover:text-accent-200" onClick={() => openPalette(p.char)}>
                Try it
              </button>
            </li>
          ))}
        </ul>
        <h3 className="mt-5 mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Inside the palette</h3>
        <ul className="flex flex-col gap-1.5">
          {PALETTE_TIPS.map((t) => (
            <li key={t.keys} className="flex items-center gap-3 text-[13px] text-zinc-400">
              <Keys keys={t.keys} className="w-24" />
              {t.text}
            </li>
          ))}
        </ul>
      </Section>

      <Section id="matchers" title="Paste an identifier" icon={Search}>
        <p className="mb-3 text-[13px] text-zinc-400">
          Paste an id from an error message, a log line or a ticket. Recognized shapes are resolved first and shown at the top; press <Kbd>Enter</Kbd> to jump.
        </p>
        <ExampleTable rows={MATCHERS.map((r) => [r.example, r.finds])} head={['Paste', 'Finds']} />
      </Section>

      <Section id="shortcuts" title="Keyboard shortcuts" icon={Keyboard}>
        <ShortcutList />
      </Section>

      <p className="pb-6 text-xs text-zinc-500">
        Scripts can search too, with <Code>GET /api/v1/search?q=…</Code> and an API key. Your browser can also add Opsvorn as a search engine: look for “Add Opsvorn”
        in the address bar’s search settings.
      </p>
    </div>
  );
}

function Section({ id, title, icon: Icon, children }: { id: string; title: string; icon: LucideIcon; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <SectionCard title={title} icon={<Icon />}>
        {children}
      </SectionCard>
    </section>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-zinc-800/80 px-1 py-0.5 font-mono text-[12px] text-zinc-200">{children}</code>;
}

function ExampleTable({ rows, head }: { rows: Array<[string, string]>; head: [string, string] }) {
  return (
    <table className="w-full text-[13px]">
      <thead>
        <tr className="text-left text-[11px] tracking-wider text-zinc-500 uppercase">
          <th className="w-[42%] pb-1.5 font-medium">{head[0]}</th>
          <th className="pb-1.5 font-medium">{head[1]}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-zinc-800/60">
        {rows.map(([a, b]) => (
          <tr key={a}>
            <td className="py-2 pr-4 align-top">
              {a.includes('…') || a.includes('·') ? (
                <span className="font-mono text-xs break-all text-zinc-200">{a}</span>
              ) : (
                <Link to={`/search?${new URLSearchParams({ q: a })}`} className="font-mono text-xs break-all text-accent-300 hover:text-accent-200">
                  {a}
                </Link>
              )}
            </td>
            <td className="py-2 align-top text-zinc-400">{b}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The kinds of results this server can search, from the provider registry. */
function Kinds() {
  const providers = useSearchProviders();
  const list = providers.data?.providers ?? [];
  if (!list.length) return null;
  return (
    <>
      <h3 className="mt-5 mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">What you can search</h3>
      <div className="flex flex-wrap gap-1.5">
        {list.map((p) => (
          <Link
            key={p.type}
            to={`/search?${new URLSearchParams({ q: `type:${p.type}` })}`}
            title={`type:${p.type}`}
            className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-0.5 text-xs text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
          >
            {p.label}
          </Link>
        ))}
      </div>
    </>
  );
}

function ShortcutList() {
  const all = useShortcuts();
  const groups = shortcutSections(all);
  return (
    <div className="grid gap-x-10 gap-y-6 sm:grid-cols-2" data-testid="help-shortcuts">
      {groups.map(([section, items]) => (
        <div key={section}>
          <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">{section}</h3>
          <ul className="divide-y divide-zinc-800/60">
            {items.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-4 py-1.5 text-[13px] text-zinc-300">
                <span className="min-w-0 truncate">{s.description}</span>
                <Keys keys={s.keys} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
