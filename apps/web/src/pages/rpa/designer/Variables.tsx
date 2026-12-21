import { clsx } from 'clsx';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { EXPR_FUNCTIONS } from '@shared/rpa-expr';
import { definedVariables, vaultReferences, type RpaDefinition, type RpaVaultEntry } from '@shared/rpa';
import { SearchInput } from '../../../components/form';
import { CopyButton } from '../../../components/data';

interface VarRow {
  path: string;
  detail?: string;
  stepId?: string | null;
}

const BUILT_INS: VarRow[] = [
  { path: 'run.id', detail: 'Run id' },
  { path: 'run.number', detail: 'Run number of this bot (#42)' },
  { path: 'run.trigger', detail: 'manual, schedule, webhook, alert…' },
  { path: 'run.attempt', detail: 'Attempt, 1 unless retried' },
  { path: 'run.startedAt', detail: 'ISO time the run started' },
  { path: 'run.traceId', detail: 'Trace id of the run (APM)' },
  { path: 'bot.name', detail: 'Bot name' },
  { path: 'bot.version', detail: 'Published version running' },
  { path: 'outputs.name', detail: 'Outputs set so far' },
];

const FN_GROUPS: Record<string, string> = { text: 'Text', number: 'Numbers', list: 'Lists', date: 'Dates', data: 'Data', other: 'Other' };

/** Everything a step can read with {{ }} or in an expression, plus the expression functions. */
export function VariablesPanel({
  definition,
  vault,
  vaultNames,
  env,
  onSelectStep,
}: {
  definition: RpaDefinition;
  vault: RpaVaultEntry[];
  /** Entries this bot may use. */
  vaultNames: string[];
  env: Record<string, string>;
  onSelectStep: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const match = (r: { path: string; detail?: string }) => !needle || r.path.toLowerCase().includes(needle) || r.detail?.toLowerCase().includes(needle);

  const sections = useMemo(() => {
    const inputs: VarRow[] = (definition.inputs ?? []).map((i) => ({ path: `inputs.${i.name}`, detail: `${i.label || i.type}${i.required ? ' · required' : ''}` }));
    const vars: VarRow[] = definedVariables(definition).map((v) => ({ path: v.name, detail: `set by ${v.source}`, stepId: v.stepId }));
    const allowed = new Set(vaultNames);
    const secrets: VarRow[] = vault
      .filter((e) => allowed.has(e.name))
      .flatMap((e) => vaultReferences(e.type, e.fields).map((f) => ({ path: `vault.${e.name}.${f}`, detail: f === 'code' ? 'current TOTP code' : e.type })));
    const envRows: VarRow[] = Object.keys(env)
      .sort()
      .map((k) => ({ path: `env.${k}`, detail: 'environment' }));
    return [
      { title: 'Inputs', rows: inputs, empty: 'No inputs defined.' },
      { title: 'Variables', rows: vars, empty: 'Steps that save a variable add it here.' },
      { title: 'Vault', rows: secrets, empty: 'No vault entries available to this bot.' },
      { title: 'Environment', rows: envRows, empty: 'No environment variables (RPA → Vault → Environment).' },
      { title: 'Run', rows: BUILT_INS, empty: '' },
    ];
  }, [definition, vault, vaultNames, env]);

  const fns = EXPR_FUNCTIONS.filter((f) => !needle || f.name.includes(needle) || f.description.toLowerCase().includes(needle));

  return (
    <div className="flex flex-col gap-3">
      <SearchInput value={q} onChange={setQ} placeholder="Filter variables and functions" className="sm:w-full" />
      <p className="text-xs leading-relaxed text-zinc-400">
        In text fields wrap a path in <code className="rounded bg-zinc-800 px-1 text-zinc-200">{'{{ }}'}</code>; expression fields take it as is, e.g.{' '}
        <code className="rounded bg-zinc-800 px-1 text-zinc-200">round(number(total), 2)</code>. Vault values are masked in logs, step details, errors and outputs.
      </p>
      {sections.map((s) => {
        const rows = s.rows.filter(match);
        if (needle && rows.length === 0) return null;
        return (
          <Section key={s.title} title={s.title} count={s.rows.length}>
            {rows.length === 0 ? (
              <p className="px-2 py-1.5 text-xs text-zinc-500">{s.empty}</p>
            ) : (
              rows.map((r) => (
                <div key={r.path} className="group flex items-center gap-2 rounded-md px-2 py-1 hover:bg-zinc-800/50">
                  <code className="min-w-0 shrink truncate font-mono text-xs text-zinc-100">{r.path}</code>
                  {r.stepId ? (
                    <button type="button" onClick={() => onSelectStep(r.stepId!)} className="min-w-0 flex-1 cursor-pointer truncate text-left text-[11px] text-zinc-500 hover:text-accent-300">
                      {r.detail}
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">{r.detail}</span>
                  )}
                  <CopyButton text={`{{ ${r.path} }}`} size="xs" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />
                </div>
              ))
            )}
          </Section>
        );
      })}
      {(!needle || fns.length > 0) && (
        <Section title="Functions" count={EXPR_FUNCTIONS.length} defaultOpen={Boolean(needle)}>
          {Object.entries(FN_GROUPS).map(([g, label]) => {
            const list = fns.filter((f) => f.group === g);
            if (!list.length) return null;
            return (
              <div key={g} className="mb-1.5">
                <div className="px-2 pt-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">{label}</div>
                {list.map((f) => (
                  <div key={f.name} className="rounded-md px-2 py-1 hover:bg-zinc-800/50">
                    <code className="font-mono text-xs text-sky-200">{f.sig}</code>
                    <div className="text-[11px] leading-snug text-zinc-500">{f.description}</div>
                  </div>
                ))}
              </div>
            );
          })}
        </Section>
      )}
    </div>
  );
}

function Section({ title, count, children, defaultOpen = true }: { title: string; count: number; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-lg border border-zinc-800">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-xs font-medium text-zinc-300">
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {title}
        <span className={clsx('ml-auto rounded px-1.5 text-[10px]', count ? 'bg-zinc-800 text-zinc-300' : 'text-zinc-600')}>{count}</span>
      </button>
      {open && <div className="border-t border-zinc-800 p-1">{children}</div>}
    </div>
  );
}
