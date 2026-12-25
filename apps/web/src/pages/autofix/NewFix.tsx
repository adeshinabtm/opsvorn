// "New fix": start a session from a signal Opsvorn already has, or from a problem reported by hand.
import { FilePlus2, Trash2, Wand2 } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { AUTOFIX_SOURCE_LABELS, type AutofixCreateInput, type AutofixOverview, type AutofixPayload, type AutofixSource } from '@shared/autofix';
import { Field, FormGrid, Input, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, IconButton } from '../../components/ui';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { AF_KEY, autofixApi } from './api';

const REF_HINTS: Partial<Record<AutofixSource, { label: string; hint: string }>> = {
  apm_error: { label: 'Error issue ID', hint: 'Open the error in APM → Errors and copy the ID from the address bar.' },
  error: { label: 'Error ID', hint: 'The ID of the error group.' },
  debugger: { label: 'Snapshot ID', hint: 'A debugger snapshot with the variables at the failure.' },
  ci_test: { label: 'CI test ID', hint: 'A failing or flaky test from CI visibility.' },
  quality: { label: 'Test ID', hint: 'A failing or flaky test from test quality.' },
  codesec: { label: 'Finding ID', hint: 'A code security or dependency finding.' },
  dbm: { label: 'Recommendation ID', hint: 'A database recommendation, such as a missing index.' },
  optimization: { label: 'Recommendation ID', hint: 'A workload rightsizing recommendation.' },
};

type Mode = 'signal' | 'manual';
type ManualKind = 'error' | 'test';

interface FileDraft {
  path: string;
  content: string;
}

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);

export function NewFixModal({ open, onClose, overview }: { open: boolean; onClose: () => void; overview: AutofixOverview | undefined }) {
  const navigate = useNavigate();
  const signalSources = (overview?.sources ?? []).filter((s) => s.source !== 'manual');
  const usable = signalSources.filter((s) => s.available && s.enabled);
  const manualAllowed = overview?.sources.find((s) => s.source === 'manual')?.enabled ?? true;
  const [mode, setMode] = useState<Mode>(usable.length ? 'signal' : 'manual');
  const [source, setSource] = useState<AutofixSource | ''>(usable[0]?.source ?? '');
  const [sourceRef, setSourceRef] = useState('');
  const [repo, setRepo] = useState('');
  const [ref, setRef] = useState('');
  const [kind, setKind] = useState<ManualKind>('error');
  const [title, setTitle] = useState('');
  const [service, setService] = useState('');
  const [env, setEnv] = useState('');
  const [version, setVersion] = useState('');
  const [errorType, setErrorType] = useState('');
  const [message, setMessage] = useState('');
  const [stack, setStack] = useState('');
  const [testName, setTestName] = useState('');
  const [testSuite, setTestSuite] = useState('');
  const [testFile, setTestFile] = useState('');
  const [testError, setTestError] = useState('');
  const [flaky, setFlaky] = useState(false);
  const [logs, setLogs] = useState('');
  const [files, setFiles] = useState<FileDraft[]>([]);
  const [tried, setTried] = useState(false);

  const create = useAction((input: AutofixCreateInput) => autofixApi.create(input), {
    invalidate: [AF_KEY],
    onSuccess: (s) => {
      toast.success(s.created ? 'Fix session started' : 'A fix for this is already in progress');
      onClose();
      navigate(`/autofix/sessions/${s.id}`);
    },
  });

  const effectiveSource = source || usable[0]?.source || '';
  const refHint = effectiveSource ? REF_HINTS[effectiveSource] : undefined;
  const errors = {
    sourceRef: mode === 'signal' && !sourceRef.trim() ? `Enter the ${(refHint?.label ?? 'ID').toLowerCase()}` : null,
    source: mode === 'signal' && !effectiveSource ? 'No source can start a fix here' : null,
    title: mode === 'manual' && !title.trim() ? 'Give the problem a title' : null,
    what:
      mode === 'manual' && kind === 'error' && !errorType.trim() && !message.trim() && !stack.trim()
        ? 'Describe the error: its type, message or stack trace'
        : mode === 'manual' && kind === 'test' && !testName.trim()
          ? 'Enter the name of the test'
          : null,
    files: files.some((f) => !f.path.trim()) ? 'Every file needs a path' : null,
  };
  const invalid = Object.values(errors).some(Boolean);

  const submit = () => {
    setTried(true);
    if (invalid) return;
    const base = { repo: repo.trim() || undefined, ref: ref.trim() || undefined };
    if (mode === 'signal') {
      create.mutate({ source: effectiveSource as AutofixSource, sourceRef: sourceRef.trim(), ...base });
      return;
    }
    const payload: AutofixPayload = {
      title: title.trim(),
      service: service.trim() || undefined,
      env: env.trim() || undefined,
      version: version.trim() || undefined,
      logs: logs.trim() ? lines(logs) : undefined,
      files: files.length ? files.map((f) => ({ path: f.path.trim(), content: f.content })) : undefined,
    };
    if (kind === 'error') {
      payload.errorType = errorType.trim() || undefined;
      payload.message = message.trim() || undefined;
      payload.stack = stack.trim() || undefined;
    } else {
      payload.test = { name: testName.trim(), suite: testSuite.trim() || undefined, file: testFile.trim() || undefined, error: testError.trim() || undefined, flaky };
    }
    create.mutate({ source: 'manual', ...base, payload });
  };

  const show = (e: string | null) => (tried ? e : null);

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Wand2 />}
      title="New fix"
      description="Opsvorn gathers the evidence, explains the root cause and writes a minimal patch. Nothing reaches your repository until someone approves it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Wand2 />} loading={create.isPending} onClick={submit} disabled={tried && invalid}>
            Start fix
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <SegmentedControl<Mode>
          value={mode}
          onChange={setMode}
          options={[
            { value: 'signal', label: 'From a signal' },
            ...(manualAllowed ? [{ value: 'manual' as const, label: 'Report a problem' }] : []),
          ]}
        />

        {mode === 'signal' ? (
          <FormGrid>
            <Field label="Source" error={show(errors.source)} hint={signalSources.some((s) => !s.available) ? 'Sources whose area is not available here are greyed out.' : undefined}>
              <Select
                value={effectiveSource}
                onChange={(e) => setSource(e.target.value as AutofixSource)}
                options={signalSources.map((s) => ({
                  value: s.source,
                  label: `${s.label}${!s.available ? ' (not available)' : !s.enabled ? ' (off in policy)' : ''}`,
                  disabled: !s.available || !s.enabled,
                }))}
              />
            </Field>
            <Field label={refHint?.label ?? 'ID'} hint={refHint?.hint} error={show(errors.sourceRef)} required>
              <Input mono value={sourceRef} onChange={(e) => setSourceRef(e.target.value)} placeholder="ID" data-autofocus />
            </Field>
          </FormGrid>
        ) : (
          <>
            <Field label="Title" error={show(errors.title)} required>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Checkout crashes when the cart is empty" data-autofocus />
            </Field>
            <FormGrid cols={3}>
              <Field label="Service">
                <Input mono value={service} onChange={(e) => setService(e.target.value)} placeholder="checkout" />
              </Field>
              <Field label="Environment">
                <Input mono value={env} onChange={(e) => setEnv(e.target.value)} placeholder="production" />
              </Field>
              <Field label="Version">
                <Input mono value={version} onChange={(e) => setVersion(e.target.value)} placeholder="Commit SHA or release" />
              </Field>
            </FormGrid>
            <SegmentedControl<ManualKind>
              size="sm"
              value={kind}
              onChange={setKind}
              options={[
                { value: 'error', label: 'Error' },
                { value: 'test', label: 'Failing test' },
              ]}
            />
            {kind === 'error' ? (
              <>
                <FormGrid>
                  <Field label="Error type">
                    <Input mono value={errorType} onChange={(e) => setErrorType(e.target.value)} placeholder="TypeError" />
                  </Field>
                  <Field label="Message" error={show(errors.what)}>
                    <Input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Cannot read properties of undefined (reading 'total')" />
                  </Field>
                </FormGrid>
                <Field label="Stack trace" hint="The frames point Opsvorn at the code to read and fix.">
                  <Textarea mono rows={5} value={stack} onChange={(e) => setStack(e.target.value)} placeholder={'TypeError: …\n    at cartTotal (/app/src/cart.ts:42:18)'} />
                </Field>
              </>
            ) : (
              <>
                <FormGrid>
                  <Field label="Test name" error={show(errors.what)} required>
                    <Input value={testName} onChange={(e) => setTestName(e.target.value)} placeholder="applies the discount once" />
                  </Field>
                  <Field label="Suite">
                    <Input value={testSuite} onChange={(e) => setTestSuite(e.target.value)} placeholder="cart" />
                  </Field>
                </FormGrid>
                <FormGrid>
                  <Field label="Test file">
                    <Input mono value={testFile} onChange={(e) => setTestFile(e.target.value)} placeholder="src/cart.test.ts" />
                  </Field>
                  <Field label="Flaky">
                    <Toggle checked={flaky} onChange={setFlaky} label="Passes and fails on the same code" />
                  </Field>
                </FormGrid>
                <Field label="Failure output">
                  <Textarea mono rows={4} value={testError} onChange={(e) => setTestError(e.target.value)} />
                </Field>
              </>
            )}
            <Field label="Log lines" hint="Optional. One per line.">
              <Textarea mono rows={3} value={logs} onChange={(e) => setLogs(e.target.value)} />
            </Field>
          </>
        )}

        <FormGrid>
          <Field label="Repository" hint={mode === 'signal' ? 'Optional. Overrides the repository Opsvorn finds for the service.' : 'owner/name, group/project or a URL.'}>
            <Input mono value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="acme/checkout" />
          </Field>
          <Field label="Commit or branch" hint="Optional. Opsvorn reads the deployed commit when it knows it.">
            <Input mono value={ref} onChange={(e) => setRef(e.target.value)} placeholder="main" />
          </Field>
        </FormGrid>

        {mode === 'manual' && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[13px] font-medium text-zinc-200">Source files</div>
                <p className="text-xs text-zinc-500">Paste the files to fix when no repository connection can read them (at most 20).</p>
              </div>
              <Button size="sm" variant="secondary" icon={<FilePlus2 />} disabled={files.length >= 20} onClick={() => setFiles((fs) => [...fs, { path: '', content: '' }])}>
                Add file
              </Button>
            </div>
            {show(errors.files) && <p className="text-xs text-rose-400">{errors.files}</p>}
            {files.map((f, i) => (
              <div key={i} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
                <div className="flex items-center gap-2">
                  <Input
                    mono
                    aria-label="File path"
                    value={f.path}
                    onChange={(e) => setFiles((fs) => fs.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)))}
                    placeholder="src/cart.ts"
                    className="flex-1"
                  />
                  <IconButton label="Remove file" onClick={() => setFiles((fs) => fs.filter((_, j) => j !== i))}>
                    <Trash2 />
                  </IconButton>
                </div>
                <Textarea
                  mono
                  rows={6}
                  aria-label={`Contents of ${f.path || 'the file'}`}
                  value={f.content}
                  onChange={(e) => setFiles((fs) => fs.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))}
                />
              </div>
            ))}
          </div>
        )}
        <button type="submit" hidden />
      </form>
      {mode === 'signal' && !usable.length && (
        <p className="mt-3 text-xs text-zinc-500">
          No signal source is available and enabled. {manualAllowed ? 'Report the problem by hand instead.' : `Turn on a source such as ${AUTOFIX_SOURCE_LABELS.apm_error} in the policy.`}
        </p>
      )}
    </Modal>
  );
}
