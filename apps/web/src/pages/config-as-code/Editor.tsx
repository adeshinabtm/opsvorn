import { Check, ClipboardCheck, Download, Eraser, FileCode2, ListChecks, Plus } from 'lucide-react';
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import { KeyValueEditor, Textarea, Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { gitopsApi, useKinds, type PlanDetail, type RunInput, type ValidateResult } from './api';
import { reportPlan, summaryText, useRefreshAll } from './actions';
import { IssueList, PlanBody, PlanStatusBadge, Section, SummaryChips } from './parts';
import { toYaml } from './yaml';

/** Import and other tabs hand documents to the editor through this sessionStorage key. */
export const EDITOR_HANDOFF_KEY = 'opsvorn.gitops.editor.handoff';
const DRAFT_KEY = 'opsvorn.gitops.editor.draft';

export function sendToEditor(yaml: string) {
  try {
    sessionStorage.setItem(EDITOR_HANDOFF_KEY, yaml);
  } catch {
    // Storage is full or disabled; the editor opens with its draft instead.
  }
}

function initialText(): string {
  try {
    return sessionStorage.getItem(EDITOR_HANDOFF_KEY) ?? localStorage.getItem(DRAFT_KEY) ?? '';
  } catch {
    return '';
  }
}

type Result = { type: 'validate'; data: ValidateResult } | { type: 'plan'; plan: PlanDetail; sig: string } | { type: 'applied'; plan: PlanDetail };

const signature = (i: RunInput) => JSON.stringify([i.yaml, !!i.prune, !!i.takeOver, Object.entries(i.env ?? {}).sort()]);

export function EditorTab() {
  const [text, setText] = useState(initialText);
  const [prune, setPrune] = useState(false);
  const [takeOver, setTakeOver] = useState(false);
  const [env, setEnv] = useState<Record<string, string>>({});
  const [envVersion, setEnvVersion] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const kinds = useKinds();
  const isResponder = useCan('responder');
  const refresh = useRefreshAll();

  useEffect(() => {
    try {
      sessionStorage.removeItem(EDITOR_HANDOFF_KEY);
    } catch {
      // ignore
    }
  }, []);
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        if (text.length < 1_000_000) localStorage.setItem(DRAFT_KEY, text);
      } catch {
        // ignore
      }
    }, 400);
    return () => clearTimeout(t);
  }, [text]);

  const input: RunInput = useMemo(() => ({ yaml: text, prune, takeOver, env: Object.keys(env).length ? env : undefined }), [text, prune, takeOver, env]);
  const sig = signature(input);
  const empty = !text.trim();

  /** Adds empty rows for envRef names the documents use. */
  const addEnvNames = (names: string[]) => {
    const missing = names.filter((n) => !(n in env));
    if (!missing.length) return;
    setEnv({ ...env, ...Object.fromEntries(missing.map((n) => [n, ''])) });
    setEnvVersion((v) => v + 1);
  };

  const validate = useAction((yaml: string) => gitopsApi.validate(yaml), {
    onSuccess: (data) => {
      setResult({ type: 'validate', data });
      addEnvNames(data.env);
    },
  });
  const preview = useAction((i: RunInput) => gitopsApi.preview(i), {
    onSuccess: ({ plan }, i) => setResult({ type: 'plan', plan, sig: signature(i) }),
  });
  const apply = useAction((i: RunInput) => gitopsApi.apply(i), {
    onSuccess: ({ plan }) => {
      refresh();
      reportPlan(plan);
      setResult({ type: 'applied', plan });
    },
  });
  const busy = validate.isPending || preview.isPending || apply.isPending;

  const load = async (yaml: string, label: string) => {
    if (text.trim() && !(await confirmDialog({ title: 'Replace the editor contents?', message: `The current text is replaced by ${label}.`, confirmLabel: 'Replace' }))) return;
    setText(yaml);
    setResult(null);
  };
  const loadExport = useAction((managedOnly: boolean) => gitopsApi.exportYaml({ managedOnly, dependencies: true }), {
    onSuccess: (yaml, managedOnly) => void load(yaml, managedOnly ? 'the resources managed by code' : 'every resource'),
  });
  const addExample = (kind: string) => {
    const k = kinds.data?.kinds.find((x) => x.kind === kind);
    if (!k) return;
    const doc = toYaml([k.example]);
    setText((t) => (t.trim() ? `${t.replace(/\s*$/, '')}\n---\n${doc}` : doc));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!empty && !busy) preview.mutate(input);
      return;
    }
    if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    const el = e.currentTarget;
    const { selectionStart: a, selectionEnd: b } = el;
    const next = `${text.slice(0, a)}  ${text.slice(b)}`;
    setText(next);
    requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
  };

  const plan = result?.type === 'plan' ? result.plan : null;
  const stale = result?.type === 'plan' && result.sig !== sig;
  const canApply = isResponder && !!plan && !stale && plan.status === 'planned';
  const deletes = plan?.summary.delete ?? 0;
  const lines = text ? text.split('\n').length : 0;
  const docCount = text
    .split(/^---(?=\s|$).*$/m)
    .filter((d) => d.split('\n').some((l) => l.trim() && !l.trim().startsWith('#'))).length;

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(340px,420px)]">
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Menu
            align="left"
            width="w-64"
            header={<div className="px-2 pt-1 pb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Add an example</div>}
            items={(kinds.data?.kinds ?? []).map((k) => ({ label: k.kind, hint: k.category, onClick: () => addExample(k.kind) }))}
            trigger={({ toggle }) => (
              <Button size="sm" icon={<Plus />} onClick={toggle}>
                Example
              </Button>
            )}
          />
          <Menu
            align="left"
            width="w-64"
            items={[
              { label: 'Resources managed by code', onClick: () => loadExport.mutate(true) },
              { label: 'Every resource', onClick: () => loadExport.mutate(false) },
            ]}
            trigger={({ toggle }) => (
              <Button size="sm" icon={<Download />} loading={loadExport.isPending} onClick={toggle}>
                Load from Opsvorn
              </Button>
            )}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={<Eraser />}
            disabled={empty}
            onClick={async () => {
              if (await confirmDialog({ title: 'Clear the editor?', message: 'The draft is removed.', confirmLabel: 'Clear', danger: true })) {
                setText('');
                setResult(null);
              }
            }}
          >
            Clear
          </Button>
          <span className="tabular ml-auto text-[11px] text-zinc-500">
            {docCount} document{docCount === 1 ? '' : 's'} · {lines} line{lines === 1 ? '' : 's'} · draft saved in this browser
          </span>
        </div>
        <Textarea
          mono
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          spellCheck={false}
          wrap="off"
          rows={30}
          aria-label="Documents"
          placeholder={'apiVersion: opsvorn.com/v1\nkind: Monitor\nmetadata:\n  name: checkout-api\nspec:\n  name: Checkout API\n  type: http\n  config:\n    url: https://checkout.example.com/health\n\n# Add examples with the button above, or paste documents exported with opsvornctl.'}
          className="min-h-[560px] resize-y text-[12px] leading-[1.6]"
        />
        <p className="text-[11px] text-zinc-500">
          Separate documents with <code className="text-zinc-400">---</code>. Reference secrets with{' '}
          <code className="text-zinc-400">secretRef: {'{ name, key }'}</code> and per-environment values with <code className="text-zinc-400">envRef: NAME</code>. ⌘/Ctrl + Enter
          previews the plan.
        </p>
      </div>

      <div className="min-w-0 space-y-4">
        <Section title="Options">
          <div className="space-y-3">
            <Toggle
              size="sm"
              checked={prune}
              onChange={setPrune}
              label="Prune"
              description="Delete resources that were applied from the editor, CLI or API and are no longer in these documents (only kinds the documents contain)."
            />
            <Toggle
              size="sm"
              checked={takeOver}
              onChange={setTakeOver}
              label="Take over"
              description="Move resources that a Git source manages to these documents. The source reports them as conflicts until its files are changed."
            />
            <div>
              <div className="mb-1.5 text-xs font-medium text-zinc-300">Variables</div>
              <p className="mb-2 text-[11px] text-zinc-500">Values for envRef references. Validate fills in the names the documents use.</p>
              <KeyValueEditor key={envVersion} value={env} onChange={setEnv} keyPlaceholder="NAME" valuePlaceholder="value" addLabel="Add variable" />
            </div>
          </div>
        </Section>

        <div className="flex flex-wrap gap-2">
          <Button icon={<ListChecks />} disabled={empty || busy} loading={validate.isPending} onClick={() => validate.mutate(text)}>
            Validate
          </Button>
          <Button icon={<ClipboardCheck />} disabled={empty || busy} loading={preview.isPending} onClick={() => preview.mutate(input)}>
            Preview plan
          </Button>
          <Button
            variant={deletes ? 'danger' : 'primary'}
            icon={<Check />}
            className="ml-auto"
            disabled={!canApply || busy}
            loading={apply.isPending}
            title={!isResponder ? 'Applying needs the responder role' : !plan ? 'Preview the plan first' : stale ? 'The documents changed; preview again' : undefined}
            onClick={async () => {
              if (!plan) return;
              const ok = await confirmDialog({
                title: 'Apply these documents?',
                message: `${summaryText(plan.summary)}. The resources become managed by code; later changes made elsewhere are reported as drift.`,
                confirmLabel: deletes ? `Apply and delete ${deletes}` : 'Apply',
                danger: deletes > 0,
              });
              if (ok) apply.mutate(input);
            }}
          >
            Apply
          </Button>
        </div>

        {result?.type === 'validate' && <ValidationView data={result.data} />}
        {result && result.type !== 'validate' && (
          <Section
            title={
              <span className="flex items-center gap-2">
                {result.type === 'applied' ? 'Result' : 'Plan'}
                <PlanStatusBadge status={result.plan.status} />
              </span>
            }
            actions={
              result.plan.id ? (
                <Link to={`/config-as-code?tab=plans&plan=${result.plan.id}`} className="text-xs text-zinc-400 hover:text-accent-200">
                  Open plan
                </Link>
              ) : undefined
            }
          >
            {stale && (
              <p className="mb-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.05] px-3 py-2 text-xs text-amber-200/90">
                The documents or options changed since this plan. Preview again before applying.
              </p>
            )}
            <SummaryChips summary={result.plan.summary} className="mb-3" />
            <PlanBody plan={result.plan} />
          </Section>
        )}
        {!result && (
          <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs leading-relaxed text-zinc-500">
            <FileCode2 className="mx-auto mb-2 size-5 text-zinc-600" />
            Validate checks the documents without reading anything. Preview compares them with what exists and shows every change; nothing changes
            until you apply.
          </div>
        )}
      </div>
    </div>
  );
}

function ValidationView({ data }: { data: ValidateResult }) {
  const kinds = Object.entries(data.kinds);
  return (
    <Section title={<span className="flex items-center gap-2">Validation {data.valid ? <Badge tone="emerald">Valid</Badge> : <Badge tone="rose">Invalid</Badge>}</span>}>
      <div className="space-y-3 text-xs">
        <p className="text-zinc-400">
          {data.documents} document{data.documents === 1 ? '' : 's'}
          {kinds.length > 0 && `: ${kinds.map(([k, n]) => `${n} ${k}`).join(', ')}`}
        </p>
        <IssueList issues={data.errors} tone="error" title="Errors" />
        <IssueList issues={data.warnings} tone="warning" title="Warnings" />
        {data.secrets.length > 0 && (
          <div>
            <div className="mb-1 text-zinc-500">Secrets referenced (checked when planning)</div>
            <div className="flex flex-wrap gap-1">
              {data.secrets.map((s) => (
                <code key={s} className="rounded bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {s}
                </code>
              ))}
            </div>
          </div>
        )}
        {data.env.length > 0 && (
          <div>
            <div className="mb-1 text-zinc-500">Variables referenced</div>
            <div className="flex flex-wrap gap-1">
              {data.env.map((s) => (
                <code key={s} className="rounded bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {s}
                </code>
              ))}
            </div>
          </div>
        )}
      </div>
    </Section>
  );
}
