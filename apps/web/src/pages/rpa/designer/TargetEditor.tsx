import { clsx } from 'clsx';
import { ChevronDown, ChevronUp, Crosshair, Plus, X } from 'lucide-react';
import { RPA_SELECTOR_KINDS, type RpaSelector, type RpaSelectorKind, type RpaTarget } from '@shared/rpa';
import { Checkbox, Input, NumberInput, Select } from '../../../components/form';
import { Button, IconButton } from '../../../components/ui';

const KIND_LABELS: Record<RpaSelectorKind, string> = {
  role: 'Role',
  label: 'Label',
  text: 'Text',
  placeholder: 'Placeholder',
  testid: 'Test id',
  css: 'CSS',
  xpath: 'XPath',
};

const KIND_HINTS: Record<RpaSelectorKind, string> = {
  role: 'Accessible name, e.g. Sign in',
  label: 'Label text of the field',
  text: 'Visible text',
  placeholder: 'Placeholder text',
  testid: 'data-testid value',
  css: '#login-form button[type=submit]',
  xpath: '//button[contains(., "Sign in")]',
};

const ROLES = ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'tab', 'menuitem', 'heading', 'row', 'cell', 'img', 'dialog', 'searchbox', 'spinbutton', 'switch'];

const EXACT_KINDS: RpaSelectorKind[] = ['role', 'label', 'text', 'placeholder'];

export function emptyTarget(): RpaTarget {
  return { selectors: [{ by: 'role', role: 'button', value: '' }] };
}

/** A list of selectors (tried in order, first match wins), with nth and a description. */
export function TargetEditor({
  value,
  onChange,
  onPick,
  invalid,
}: {
  value: RpaTarget | undefined;
  onChange: (t: RpaTarget | undefined) => void;
  onPick?: () => void;
  invalid?: boolean;
}) {
  const target = value ?? { selectors: [] };
  const selectors = target.selectors ?? [];
  const set = (patch: Partial<RpaTarget>) => onChange({ ...target, ...patch });
  const setSel = (i: number, patch: Partial<RpaSelector>) => set({ selectors: selectors.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, d: -1 | 1) => {
    const next = [...selectors];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    set({ selectors: next });
  };

  return (
    <div className={clsx('rounded-lg border bg-zinc-950/40 p-2', invalid ? 'border-rose-500/50' : 'border-zinc-800')}>
      <div className="flex flex-col gap-1.5">
        {selectors.length === 0 && <p className="px-1 py-1 text-xs text-zinc-500">No selector yet. Pick the element on the page, or add a selector.</p>}
        {selectors.map((s, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <span
              className="tabular flex size-5 shrink-0 items-center justify-center rounded bg-zinc-800 text-[10px] text-zinc-400"
              title={i === 0 ? 'Tried first' : `Fallback ${i}: used when the selectors above find nothing`}
            >
              {i + 1}
            </span>
            <Select
              inputSize="sm"
              aria-label="Find by"
              value={s.by}
              onChange={(e) => {
                const by = e.target.value as RpaSelectorKind;
                setSel(i, by === 'role' ? { by, role: s.role || 'button' } : { by, role: undefined });
              }}
              options={RPA_SELECTOR_KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }))}
              className="w-[108px] shrink-0"
            />
            {s.by === 'role' && (
              <Input inputSize="sm" mono aria-label="Role" list="rpa-aria-roles" value={s.role ?? ''} onChange={(e) => setSel(i, { role: e.target.value })} className="w-[96px] shrink-0" />
            )}
            <Input
              inputSize="sm"
              mono={s.by === 'css' || s.by === 'xpath' || s.by === 'testid'}
              aria-label="Selector value"
              value={s.value ?? ''}
              placeholder={KIND_HINTS[s.by]}
              onChange={(e) => setSel(i, { value: e.target.value })}
              className="min-w-0 flex-1"
            />
            {EXACT_KINDS.includes(s.by) && (
              <span title="Match the whole text, case-sensitively">
                <Checkbox checked={Boolean(s.exact)} onChange={(v) => setSel(i, { exact: v || undefined })} label={<span className="text-[11px] text-zinc-400">Exact</span>} />
              </span>
            )}
            <div className="flex shrink-0 items-center">
              <IconButton label="Try earlier" size="sm" onClick={() => move(i, -1)} disabled={i === 0}>
                <ChevronUp />
              </IconButton>
              <IconButton label="Try later" size="sm" onClick={() => move(i, 1)} disabled={i === selectors.length - 1}>
                <ChevronDown />
              </IconButton>
              <IconButton label="Remove selector" size="sm" onClick={() => set({ selectors: selectors.filter((_, j) => j !== i) })}>
                <X />
              </IconButton>
            </div>
          </div>
        ))}
        <datalist id="rpa-aria-roles">
          {ROLES.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-zinc-800/70 pt-2">
        {onPick && (
          <Button size="xs" variant="primary" icon={<Crosshair />} onClick={onPick}>
            Pick on page
          </Button>
        )}
        <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => set({ selectors: [...selectors, { by: 'text', value: '' }] })}>
          Add fallback
        </Button>
        <div className="ml-auto flex items-center gap-1.5" title="When several elements match: 1 uses the first, 2 the second, -1 the last">
          <span className="text-[11px] text-zinc-500">Use match</span>
          <NumberInput
            inputSize="sm"
            value={target.nth === undefined ? null : target.nth < 0 ? -1 : target.nth + 1}
            onChange={(v) => set({ nth: v === null || v === 0 || v === 1 ? undefined : v < 0 ? -1 : Math.trunc(v) - 1 })}
            placeholder="1"
            className="w-[64px]"
          />
        </div>
      </div>
      <Input
        inputSize="sm"
        aria-label="Description"
        value={target.description ?? ''}
        placeholder="Description shown in run timelines, e.g. Sign in button"
        onChange={(e) => set({ description: e.target.value || undefined })}
        className="mt-2"
      />
    </div>
  );
}
