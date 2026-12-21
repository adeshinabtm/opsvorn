import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Crosshair, ExternalLink, Globe, Play, RefreshCw, ScanSearch } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { describeSelector, type RpaDefinition, type RpaPickedElement, type RpaTarget } from '@shared/rpa';
import { Checkbox, Field, Input, SearchInput, SegmentedControl } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Badge, Button, Spinner } from '../../../components/ui';
import { ApiError, errorMessage } from '../../../lib/api';
import { useAction } from '../../../lib/hooks';
import { artifactUrl, rpaApi, useRpaRun } from '../api';
import { lastUrlBefore } from './tree';

export function describeElement(el: RpaPickedElement): string {
  const name = el.name || el.label || el.placeholder || el.text || el.testId;
  const kind = el.role ?? el.tag;
  if (!name) return kind;
  const short = name.length > 48 ? `${name.slice(0, 47)}…` : name;
  return `${short} ${kind === 'textbox' ? 'field' : kind}`;
}

/**
 * The element picker: opens a page in a real browser (directly, or by running the bot up to the
 * step being edited), then lets the user click an element on the screenshot to fill a target.
 */
export function PickerModal({
  open,
  onClose,
  botId,
  definition,
  stepId,
  inputs,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  botId: string;
  definition: RpaDefinition;
  stepId: string;
  inputs: Record<string, unknown>;
  onPick: (target: RpaTarget) => void;
}) {
  const suggested = useMemo(() => lastUrlBefore(definition, stepId), [definition, stepId]);
  const staticUrl = suggested && !suggested.includes('{{') ? suggested : '';
  const [mode, setMode] = useState<'url' | 'steps'>(staticUrl ? 'url' : 'steps');
  const [url, setUrl] = useState(staticUrl);
  const [runId, setRunId] = useState<string | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [chosen, setChosen] = useState<boolean[]>([]);

  const start = useAction(
    () => rpaApi.picker(botId, mode === 'url' ? { url: url.trim() } : { untilStepId: stepId, definition, inputs }),
    {
      onSuccess: (run) => {
        setRunId(run.id);
        setSelected(null);
        setNatural(null);
      },
    },
  );
  const run = useRpaRun(runId ?? undefined);
  const snap = useQuery({
    queryKey: ['rpa', 'snapshot', runId],
    queryFn: () => rpaApi.snapshot(runId!),
    enabled: Boolean(runId),
    retry: false,
    refetchInterval: (qr) => (qr.state.data ? false : qr.state.error instanceof ApiError && qr.state.error.status === 409 ? 1_000 : false),
  });
  const result = snap.data;
  const elements = useMemo(() => result?.elements ?? [], [result]);
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return elements
      .map((el, i) => ({ el, i }))
      .filter(({ el }) => !needle || [el.name, el.text, el.label, el.placeholder, el.role, el.tag, el.testId, el.css].some((v) => v?.toLowerCase().includes(needle)));
  }, [elements, q]);
  const current = selected !== null ? elements[selected] : undefined;

  useEffect(() => {
    setChosen(current ? current.selectors.map(() => true) : []);
  }, [current]);

  const status = snap.error instanceof ApiError ? snap.error.status : null;
  const failed = runId !== null && !result && status === 404;
  const otherError = snap.isError && status !== 404 && status !== 409;
  const loading = start.isPending || (runId !== null && !result && !failed && !otherError);

  const use = () => {
    if (!current) return;
    const selectors = current.selectors.filter((_, i) => chosen[i] !== false);
    if (!selectors.length) return;
    onPick({ selectors, description: describeElement(current) });
    onClose();
  };

  const box = (el: RpaPickedElement, i: number) => {
    if (!natural || el.box.y >= natural.h) return null;
    const active = i === selected;
    const hot = i === hover;
    return (
      <button
        key={i}
        type="button"
        aria-label={describeElement(el)}
        onMouseEnter={() => setHover(i)}
        onMouseLeave={() => setHover((h) => (h === i ? null : h))}
        onClick={() => setSelected(i)}
        className={clsx(
          'absolute cursor-pointer rounded-[2px] transition-colors',
          active ? 'z-20 bg-accent-500/25 ring-2 ring-accent-400' : hot ? 'z-10 bg-sky-400/15 ring-2 ring-sky-400/80' : 'ring-0 hover:ring-1',
        )}
        style={{
          left: `${(el.box.x / natural.w) * 100}%`,
          top: `${(el.box.y / natural.h) * 100}%`,
          width: `${(el.box.width / natural.w) * 100}%`,
          height: `${(Math.min(el.box.height, natural.h - el.box.y) / natural.h) * 100}%`,
        }}
      />
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="full"
      icon={<Crosshair className="size-4" />}
      title="Pick an element"
      description="Opsvorn opens the page in a real browser, then you click the element this step should use. Selectors are proposed in the order they are tried."
      footer={
        <>
          {result && (
            <Button variant="ghost" icon={<RefreshCw />} onClick={() => start.mutate()} loading={start.isPending} className="mr-auto">
              Load again
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Crosshair />} disabled={!current || !chosen.some(Boolean)} onClick={use}>
            Use this element
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <Field label="Start from" className="shrink-0">
            <SegmentedControl
              value={mode}
              onChange={setMode}
              options={[
                { value: 'url', label: 'A page address', icon: <Globe /> },
                { value: 'steps', label: 'Run the bot up to this step', icon: <Play /> },
              ]}
            />
          </Field>
          {mode === 'url' ? (
            <Field label="Address" className="min-w-[240px] flex-1">
              <Input
                mono
                value={url}
                placeholder="http://localhost:8080/login"
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && url.trim()) start.mutate();
                }}
              />
            </Field>
          ) : (
            <p className="min-w-[240px] flex-1 pb-2 text-xs text-zinc-500">
              Runs the draft (with its sign-in, navigation and vault values) and stops just before this step, so you pick from the exact page the step will see.
            </p>
          )}
          <Button variant="primary" icon={<ScanSearch />} loading={start.isPending} disabled={mode === 'url' && !/^https?:\/\//i.test(url.trim())} onClick={() => start.mutate()}>
            {runId ? 'Load again' : 'Load page'}
          </Button>
        </div>

        {!runId && !start.isPending && (
          <div className="flex h-72 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-800 text-center">
            <Crosshair className="size-6 text-zinc-600" />
            <p className="text-sm text-zinc-300">Load a page to start picking</p>
            <p className="max-w-md text-xs text-zinc-500">The browser runs on the bot&apos;s location. Vault values are masked in the element list; the screenshot shows the page as it is.</p>
          </div>
        )}

        {loading && (
          <div className="flex h-72 flex-col items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40">
            <Spinner className="size-5" />
            <p className="text-sm text-zinc-300">{run.data?.status === 'running' ? (mode === 'steps' ? `Running the steps before this one (${run.data.stepsDone} done)…` : 'Opening the page…') : 'Starting a browser…'}</p>
            {runId && (
              <Link to={`/rpa/runs/${runId}`} target="_blank" className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
                Follow the run <ExternalLink className="size-3" />
              </Link>
            )}
          </div>
        )}

        {failed && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-4 text-sm">
            <p className="font-medium text-rose-200">The page could not be inspected</p>
            <p className="mt-1 text-xs text-rose-200/80">{run.data?.error || 'The run ended without a page to inspect: check that a step opens one, or enter an address.'}</p>
            {runId && (
              <Link to={`/rpa/runs/${runId}`} target="_blank" className="mt-2 inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
                Open the run <ExternalLink className="size-3" />
              </Link>
            )}
          </div>
        )}
        {otherError && <p className="text-xs text-rose-300">{errorMessage(snap.error)}</p>}

        {result && (
          <div className="grid min-h-0 gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
            <div className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-950">
              <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-1.5 text-xs">
                <Globe className="size-3.5 shrink-0 text-zinc-500" />
                <span className="truncate font-mono text-zinc-300">{result.url}</span>
                <span className="ml-auto shrink-0 truncate text-zinc-500">{result.title}</span>
              </div>
              <div className="max-h-[62vh] overflow-auto">
                {result.screenshot ? (
                  <div className="relative">
                    <img
                      src={artifactUrl(result.screenshot)}
                      alt={`Screenshot of ${result.title || result.url}`}
                      className="block w-full select-none"
                      draggable={false}
                      onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                    />
                    {elements.map(box)}
                  </div>
                ) : (
                  <p className="p-6 text-center text-xs text-zinc-500">No screenshot (the page was too large); choose the element from the list.</p>
                )}
              </div>
            </div>
            <div className="flex min-h-0 min-w-0 flex-col gap-2">
              <SearchInput value={q} onChange={setQ} placeholder={`Search ${elements.length} elements…`} className="sm:w-full" />
              <div className="max-h-[34vh] min-h-[120px] overflow-auto rounded-lg border border-zinc-800">
                {visible.length === 0 && <p className="p-3 text-xs text-zinc-500">No element matches.</p>}
                {visible.map(({ el, i }) => (
                  <button
                    key={i}
                    type="button"
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover((h) => (h === i ? null : h))}
                    onClick={() => setSelected(i)}
                    className={clsx(
                      'flex w-full cursor-pointer items-center gap-2 border-b border-zinc-800/60 px-2.5 py-1.5 text-left text-xs last:border-0',
                      i === selected ? 'bg-accent-500/15 text-zinc-50' : 'text-zinc-300 hover:bg-zinc-800/60',
                    )}
                  >
                    <span className="w-16 shrink-0 truncate font-mono text-[10px] text-zinc-500">{el.role ?? el.tag}</span>
                    <span className="min-w-0 flex-1 truncate">{el.name || el.label || el.placeholder || el.text || <span className="font-mono text-zinc-500">{el.css}</span>}</span>
                  </button>
                ))}
              </div>
              {current ? (
                <div className="rounded-lg border border-accent-500/30 bg-accent-500/5 p-3">
                  <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-100">{describeElement(current)}</p>
                    <Badge tone="neutral">{current.tag}</Badge>
                  </div>
                  <p className="mt-2 mb-1 text-[11px] text-zinc-500">Selectors, tried in order:</p>
                  <div className="flex flex-col gap-1">
                    {current.selectors.map((s, i) => (
                      <Checkbox
                        key={i}
                        checked={chosen[i] !== false}
                        onChange={(v) => setChosen((c) => c.map((x, j) => (j === i ? v : x)))}
                        label={<span className="font-mono text-[11px] break-all text-zinc-300">{describeSelector(s)}</span>}
                      />
                    ))}
                  </div>
                </div>
              ) : (
                <p className="rounded-lg border border-dashed border-zinc-800 p-3 text-xs text-zinc-500">Click an element on the screenshot or in the list.</p>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
