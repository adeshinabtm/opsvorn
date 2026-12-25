// Import a browser recording: a Chrome DevTools Recorder JSON export or a Playwright script.
import { describeBrowserStep } from '@shared/synthetics';
import { clsx } from 'clsx';
import { FileUp, TriangleAlert, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { syntheticsApi, type ImportedRecording } from './api';

const SAMPLE = `import { test, expect } from '@playwright/test';

test('checkout', async ({ page }) => {
  await page.goto('https://shop.example.com/');
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.getByLabel('Email').fill('{{ SHOP_USER }}');
  await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();
});`;

/**
 * Paste or upload a recording, preview the parsed steps and hand the browser config to the caller.
 * Lines Opsvorn can't translate are listed with the reason instead of failing the whole import.
 */
export function ImportRecordingDialog({
  open,
  onClose,
  onImport,
  confirmLabel = 'Import steps',
  busy,
}: {
  open: boolean;
  onClose: () => void;
  onImport: (result: ImportedRecording) => void;
  confirmLabel?: string;
  busy?: boolean;
}) {
  const [content, setContent] = useState('');
  const [result, setResult] = useState<ImportedRecording | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const reset = () => {
    setContent('');
    setResult(null);
    setError(null);
  };
  const close = () => {
    reset();
    onClose();
  };
  const parse = async (text: string) => {
    setContent(text);
    setResult(null);
    setError(null);
    if (!text.trim()) return;
    setParsing(true);
    try {
      setResult(await syntheticsApi.importRecording(text));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setParsing(false);
    }
  };
  const readFile = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) {
      setError('That file is larger than 5 MB.');
      return;
    }
    await parse(await f.text());
  };
  const steps = result?.config.steps ?? [];

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<FileUp />}
      title="Import a recording"
      description="Paste a Chrome DevTools Recorder export (JSON) or a Playwright test. Opsvorn turns it into editable steps with resilient locators."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!steps.length} loading={busy} onClick={() => result && onImport(result)}>
            {steps.length ? `${confirmLabel} (${steps.length})` : confirmLabel}
          </Button>
        </>
      }
    >
      <div
        className={clsx('relative rounded-lg transition-shadow', dragging && 'ring-2 ring-accent-500/60')}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void readFile(e.dataTransfer.files[0]);
        }}
      >
        <Textarea
          mono
          rows={10}
          value={content}
          placeholder={SAMPLE}
          onChange={(e) => setContent(e.target.value)}
          onBlur={() => content !== '' && !result && !parsing && void parse(content)}
          className="text-xs"
          aria-label="Recording"
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" icon={<Upload />} onClick={() => file.current?.click()}>
          Upload file
        </Button>
        <input
          ref={file}
          type="file"
          accept=".json,.js,.mjs,.cjs,.ts,.mts,application/json,text/javascript,text/plain"
          className="hidden"
          onChange={(e) => {
            void readFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <Button size="sm" variant="secondary" disabled={!content.trim()} loading={parsing} onClick={() => void parse(content)}>
          Parse
        </Button>
        <span className="text-xs text-zinc-500">or drop a file on the box. Recordings are parsed, never executed.</span>
      </div>

      {error && <p className="mt-3 rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-300">{error}</p>}

      {result && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <Badge tone="accent">{result.format === 'playwright' ? 'Playwright' : 'Chrome Recorder'}</Badge>
            {result.name && <span className="font-medium text-zinc-200">{result.name}</span>}
            <span>
              {steps.length} step{steps.length === 1 ? '' : 's'}
              {result.config.viewport ? ` · ${result.config.viewport.width}×${result.config.viewport.height}` : ''}
            </span>
          </div>
          <ol className="max-h-56 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs">
            {steps.map((s, i) => (
              <li key={i} className="flex gap-2 border-b border-zinc-800/60 px-3 py-1.5 last:border-b-0">
                <span className="tabular w-5 shrink-0 text-right text-zinc-600">{i + 1}</span>
                <span className="min-w-0 truncate text-zinc-300">{describeBrowserStep(s)}</span>
              </li>
            ))}
          </ol>
          {(result.skipped.length > 0 || result.warnings.length > 0) && (
            <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
              <div className="mb-1 flex items-center gap-1.5 font-medium">
                <TriangleAlert className="size-3.5" />
                {result.skipped.length ? `${result.skipped.length} line${result.skipped.length === 1 ? '' : 's'} not imported` : 'Warnings'}
              </div>
              <ul className="space-y-0.5 text-amber-200/80">
                {result.warnings.map((w, i) => (
                  <li key={`w${i}`}>{w}</li>
                ))}
                {result.skipped.slice(0, 20).map((s, i) => (
                  <li key={`s${i}`} className="truncate">
                    {s.line ? <span className="tabular text-amber-300/60">line {s.line}: </span> : null}
                    <code className="font-mono">{s.text}</code> — {s.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
