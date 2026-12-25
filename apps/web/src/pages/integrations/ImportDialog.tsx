import type { PackValidationResult } from '@shared/packs';
import { FileUp, ShieldCheck, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Checkbox, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { packsApi } from './api';
import { Callout, plural } from './parts';

const MAX_BYTES = 1_000_000;

export function ImportDialog({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: (id: string) => void }) {
  const [text, setText] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const [result, setResult] = useState<PackValidationResult | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const reset = () => {
    setText('');
    setParseError(null);
    setResult(null);
    setConflict(null);
    setReplace(false);
  };
  const close = () => {
    reset();
    onClose();
  };

  const parse = (): unknown => {
    try {
      const value: unknown = JSON.parse(text);
      setParseError(null);
      return value;
    } catch (err) {
      setParseError(`Not valid JSON: ${errorMessage(err)}`);
      setResult(null);
      return undefined;
    }
  };

  const validate = useAction((def: unknown) => packsApi.validate(def), { onSuccess: setResult });
  const importPack = useAction(
    async (def: unknown) => {
      const checked = await packsApi.validate(def);
      setResult(checked);
      if (!checked.ok) return null;
      return packsApi.import(def, replace);
    },
    {
      invalidate: ['packs'],
      silent: true,
      success: (r) => (r ? `Imported ${r.pack.name}${r.warnings.length ? ` with ${plural(r.warnings.length, 'warning')}` : ''}` : undefined),
      onSuccess: (r) => {
        if (!r) return;
        close();
        onImported(r.pack.id);
      },
      onError: (err) => setConflict(err instanceof ApiError && err.status === 409 ? errorMessage(err) : null),
    },
  );

  const loadFile = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > MAX_BYTES) {
      setParseError('The file is larger than 1 MB');
      return;
    }
    setText(await f.text());
    setResult(null);
    setConflict(null);
    setParseError(null);
  };

  const otherError = importPack.error && !conflict ? errorMessage(importPack.error) : null;

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<Upload />}
      title="Import a custom pack"
      description="Share dashboards, monitors and log pipelines between teams and Opsvorn organizations as an opsvorn-pack.json file. Export any pack from its page to start from it."
      footer={
        <>
          <Button className="mr-auto" icon={<ShieldCheck />} disabled={!text.trim()} loading={validate.isPending} onClick={() => {
            const def = parse();
            if (def !== undefined) validate.mutate(def);
          }}>
            Validate
          </Button>
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            icon={<Upload />}
            disabled={!text.trim() || (conflict !== null && !replace)}
            loading={importPack.isPending}
            onClick={() => {
              const def = parse();
              if (def !== undefined) importPack.mutate(def);
            }}
          >
            {replace ? 'Replace pack' : 'Import'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div
          className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-zinc-700 bg-zinc-950/40 px-3 py-2.5"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void loadFile(e.dataTransfer.files[0]);
          }}
        >
          <span className="flex items-center gap-2 text-xs text-zinc-400">
            <FileUp className="size-4 text-zinc-500" />
            Drop an opsvorn-pack.json here, or paste it below.
          </span>
          <Button size="sm" onClick={() => file.current?.click()}>
            Choose file…
          </Button>
          <input
            ref={file}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              void loadFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
        <Textarea
          mono
          rows={12}
          spellCheck={false}
          aria-label="Pack definition (JSON)"
          placeholder={'{\n  "id": "my-service",\n  "name": "My service",\n  "version": "1.0.0",\n  "category": "custom",\n  …\n}'}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setResult(null);
            setConflict(null);
          }}
        />
        {parseError && <Callout tone="error">{parseError}</Callout>}
        {result && <ValidationReport result={result} />}
        {conflict && (
          <Callout tone="warn" title="This id is taken">
            {conflict}
            <Checkbox className="mt-2" checked={replace} onChange={setReplace} label="Replace the existing custom pack" />
          </Callout>
        )}
        {otherError && <Callout tone="error">{otherError}</Callout>}
      </div>
    </Modal>
  );
}

function ValidationReport({ result }: { result: PackValidationResult }) {
  const issues = [...result.errors.map((i) => ({ ...i, error: true })), ...result.warnings.map((i) => ({ ...i, error: false }))];
  return (
    <div className="flex flex-col gap-2">
      {result.ok && result.pack ? (
        <Callout tone="success" title={`${result.pack.name} v${result.pack.version} is valid`}>
          {[
            plural(result.pack.counts.dashboards, 'dashboard'),
            plural(result.pack.counts.monitors, 'monitor'),
            plural(result.pack.counts.pipelines, 'log pipeline'),
            plural(result.pack.counts.metrics, 'metric'),
          ].join(' · ')}
          {result.warnings.length > 0 && ` · ${plural(result.warnings.length, 'warning')}`}
        </Callout>
      ) : (
        <Callout tone="error" title={`${plural(result.errors.length, 'problem')} to fix before importing`} />
      )}
      {issues.length > 0 && (
        <ul className="max-h-48 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40 font-mono text-[11px]">
          {issues.map((i, n) => (
            <li key={n} className="flex gap-2 border-b border-zinc-800/60 px-3 py-1.5 last:border-b-0">
              <span className={i.error ? 'text-rose-400' : 'text-amber-400'}>{i.error ? 'error' : 'warn'}</span>
              {i.path && <span className="shrink-0 text-zinc-400">{i.path}</span>}
              <span className="min-w-0 text-zinc-300">{i.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
