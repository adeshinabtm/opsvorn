// Editor for computed columns: small spreadsheet-style formulas evaluated in the browser on top of
// a result (never sent to the database).
import { Plus, Sigma, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, IconButton } from '../../components/ui';
import { applyComputed, compileExpr, EXPR_FUNCTIONS, type ComputedColumn } from './expr';
import type { GridColumn } from './ResultGrid';
import { displayValue } from './shared';

const EXAMPLES = ['errors / total * 100', 'round(p95_ms / 1000, 2)', "if(status >= 500, 'server', 'client')", "concat(service, ' / ', env)", 'hour(bucket)'];

export function ComputedEditor({
  open,
  onClose,
  columns,
  rows,
  value,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  columns: GridColumn[];
  rows: unknown[][];
  value: ComputedColumn[];
  onSave: (v: ComputedColumn[]) => void;
}) {
  const [draft, setDraft] = useState<ComputedColumn[]>(value);
  useEffect(() => {
    if (open) setDraft(value.length ? value : [{ name: '', expr: '' }]);
  }, [open, value]);

  const checks = useMemo(() => {
    const names = columns.map((c) => c.name);
    return draft.map((c) => {
      const prior = [...names];
      names.push(c.name.trim() || 'expr');
      if (!c.expr.trim()) return { error: null as string | null };
      try {
        compileExpr(c.expr, prior);
        return { error: null };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    });
  }, [draft, columns]);

  const preview = useMemo(() => {
    const valid = draft.filter((c) => c.expr.trim());
    if (!valid.length) return null;
    return applyComputed(columns, rows.slice(0, 3), valid);
  }, [draft, columns, rows]);

  const nameError = (c: ComputedColumn, i: number) => {
    const n = c.name.trim();
    if (!n) return c.expr.trim() ? 'Name the column' : null;
    if (columns.some((col) => col.name === n) || draft.some((d, j) => j < i && d.name.trim() === n)) return 'Name already used';
    return null;
  };
  const invalid = draft.some((c, i) => c.expr.trim() && (checks[i]?.error || nameError(c, i)));

  const update = (i: number, patch: Partial<ComputedColumn>) => setDraft((d) => d.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Sigma />}
      title="Computed columns"
      description="Formulas evaluated in your browser on the rows already returned, like spreadsheet columns. Each formula can use the result's columns and the computed columns above it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={invalid}
            onClick={() => {
              onSave(draft.filter((c) => c.expr.trim()).map((c) => ({ name: c.name.trim(), expr: c.expr.trim() })));
              onClose();
            }}
          >
            Apply
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {draft.map((c, i) => {
          const ne = nameError(c, i);
          const ee = checks[i]?.error;
          return (
            <div key={i} className="flex flex-col gap-1">
              <div className="flex items-start gap-2">
                <Input aria-label="Column name" className="w-44" mono value={c.name} placeholder="name" onChange={(e) => update(i, { name: e.target.value })} aria-invalid={ne ? true : undefined} />
                <span className="pt-1.5 text-zinc-500">=</span>
                <Input
                  aria-label="Formula"
                  className="flex-1"
                  mono
                  value={c.expr}
                  placeholder="errors / total * 100"
                  onChange={(e) => update(i, { expr: e.target.value })}
                  aria-invalid={ee ? true : undefined}
                />
                <IconButton label="Remove column" onClick={() => setDraft((d) => d.filter((_, j) => j !== i))}>
                  <Trash2 />
                </IconButton>
              </div>
              {(ne || ee) && <p className="pl-1 text-xs text-rose-400">{ne ?? ee}</p>}
            </div>
          );
        })}
        <div>
          <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setDraft((d) => [...d, { name: '', expr: '' }])}>
            Add column
          </Button>
        </div>
        {preview && preview.rows.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-zinc-800">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 text-zinc-500">
                  {preview.columns.slice(columns.length).map((col) => (
                    <th key={col.name} className="px-3 py-1.5 text-left font-medium">
                      {col.name} <span className="text-[10px] text-zinc-600">{col.type}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r, ri) => (
                  <tr key={ri} className="border-b border-zinc-800/50 last:border-0">
                    {r.slice(columns.length).map((v, ci) => (
                      <td key={ci} className="px-3 py-1.5 font-mono text-zinc-200">
                        {displayValue(v, preview.columns[columns.length + ci]!.type)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-xs leading-relaxed text-zinc-400">
          <p>
            Operators <code className="text-zinc-200">+ - * / %</code>, comparisons <code className="text-zinc-200">= != &lt; &lt;= &gt; &gt;=</code>,{' '}
            <code className="text-zinc-200">and or not</code> and <code className="text-zinc-200">||</code> to join text. Text goes in quotes; write{' '}
            <code className="text-zinc-200">[column name]</code> for names that are not plain words. Nulls stay null and division by zero gives null.
          </p>
          <p className="mt-1.5">
            Functions: <span className="font-mono text-zinc-300">{EXPR_FUNCTIONS.join(', ')}</span>
          </p>
          <p className="mt-1.5">
            Examples: <span className="font-mono text-zinc-300">{EXAMPLES.join('  ·  ')}</span>
          </p>
        </div>
      </div>
    </Modal>
  );
}
