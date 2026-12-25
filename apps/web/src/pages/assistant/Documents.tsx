import clsx from 'clsx';
import { BookOpenText, ClipboardCopy, FilePlus2, FileText, MessageSquareText, Pencil, Search, Sparkles, Trash2, Wand2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { AiDocument, AiSummary, AiSummaryKind } from '@shared/assistant';
import { EmptyState, ErrorState, LoadingState, PageHeader, copyText } from '../../components/data';
import { Field, Input, NumberInput, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { hasRole, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { toast } from '../../lib/toast';
import { formatDateTime, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { MarkdownEditor } from '../incidents/markdown';
import { useIncidentList } from '../incidents/api';
import { DOCUMENT_KIND_LABELS, DOCUMENT_KINDS, aiApi, useAiStatus, useDocument, useDocuments } from './api';
import { Sources } from './chat';
import { AnswerMarkdown } from './markdown';
import { AssistantDisabled, AssistantNav, ProviderBadge } from './util';

const KIND_TONE: Record<string, 'accent' | 'rose' | 'violet' | 'sky' | 'amber' | 'neutral'> = {
  notebook: 'accent',
  incident_summary: 'rose',
  postmortem: 'violet',
  handoff: 'sky',
  alert_storm: 'amber',
};

export function KindBadge({ kind }: { kind: string }) {
  return <Badge tone={KIND_TONE[kind] ?? 'neutral'}>{DOCUMENT_KIND_LABELS[kind] ?? kind}</Badge>;
}

/** Plain-text preview: no headings, citation markers, link targets or list bullets; one sentence per line. */
const excerpt = (md: string) =>
  md
    .split('\n')
    .filter((l) => !/^\s*(#|\||([-*_]\s*){3,}$)/.test(l))
    .map((l) =>
      l
        .replace(/\[\d+\]/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
        .replace(/[*_`>[\]]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/ ([.,;:!?])/g, '$1')
        .trim(),
    )
    .filter(Boolean)
    .map((l) => (/[.!?:…]$/.test(l) ? l : `${l}.`))
    .join(' ')
    .slice(0, 220);

// ------------------------------------------------------------------------------------------ list

export function DocumentsPage() {
  useDocumentTitle('Documents · Assistant');
  const status = useAiStatus();
  const navigate = useNavigate();
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const debounced = useDebounced(q, 250);
  const docs = useDocuments({ kind: kind || undefined, q: debounced || undefined });
  const [generating, setGenerating] = useState(false);
  const create = useAction(() => aiApi.createDocument({ title: 'Untitled notebook', markdown: '', kind: 'notebook' }), {
    invalidate: [['assistant', 'documents']],
    onSuccess: (d) => navigate(`/assistant/documents/${d.id}?edit=1`),
  });
  const rows = docs.data ?? [];
  return (
    <div>
      <PageHeader
        icon={<BookOpenText />}
        title="Documents"
        description="Incident summaries, postmortem drafts, on-call handoffs, alert storm reports and notebooks saved from chat. Every claim links back to its source."
        actions={
          <>
            <Button size="sm" icon={<FilePlus2 />} loading={create.isPending} onClick={() => create.mutate()}>
              New notebook
            </Button>
            <Button size="sm" variant="primary" icon={<Wand2 />} onClick={() => setGenerating(true)} disabled={status.data?.enabled === false}>
              Generate
            </Button>
          </>
        }
        className="mb-4"
      />
      <AssistantNav />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search documents…" className="w-full sm:w-72" />
        <SegmentedControl
          size="sm"
          value={kind}
          onChange={setKind}
          options={[{ value: '', label: 'All' }, ...DOCUMENT_KINDS.map((k) => ({ value: k as string, label: DOCUMENT_KIND_LABELS[k] }))]}
        />
      </div>
      {docs.isLoading ? (
        <LoadingState />
      ) : docs.error ? (
        <ErrorState error={docs.error} onRetry={() => void docs.refetch()} />
      ) : !rows.length ? (
        <Card>
          <EmptyState
            icon={debounced || kind ? <Search /> : <BookOpenText />}
            title={debounced || kind ? 'No documents match' : 'No documents yet'}
            description={
              debounced || kind
                ? 'Try another search or kind.'
                : 'Generate an incident summary, postmortem draft or on-call handoff, or save an answer from chat.'
            }
            action={
              !debounced && !kind && status.data?.enabled !== false ? (
                <Button size="sm" variant="primary" icon={<Wand2 />} onClick={() => setGenerating(true)}>
                  Generate a document
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {rows.map((d) => (
            <DocumentCard key={d.id} d={d} />
          ))}
        </div>
      )}
      {status.data && !status.data.enabled && !rows.length && <AssistantDisabled />}
      {generating && <GenerateModal onClose={() => setGenerating(false)} />}
    </div>
  );
}

function DocumentCard({ d }: { d: AiDocument }) {
  const text = excerpt(d.markdown);
  return (
    <Link
      to={`/assistant/documents/${d.id}`}
      className="group flex min-h-36 flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
    >
      <div className="mb-2 flex items-center gap-2">
        <KindBadge kind={d.kind} />
        {d.citations.length > 0 && <span className="text-[11px] text-zinc-600">{pluralize(d.citations.length, 'source')}</span>}
        <span className="ml-auto text-[11px] text-zinc-600" title={formatDateTime(d.updatedAt)}>
          {relativeTime(d.updatedAt)}
        </span>
      </div>
      <h3 className="line-clamp-2 text-[13.5px] font-semibold text-zinc-100 group-hover:text-zinc-50">{d.title}</h3>
      <p className={clsx('mt-1 line-clamp-3 flex-1 text-[12px] leading-relaxed', text ? 'text-zinc-500' : 'text-zinc-700 italic')}>{text || 'Empty'}</p>
      <div className="mt-3 flex items-center gap-2 text-[11px] text-zinc-600">
        <FileText className="size-3" />
        <span className="truncate">
          {d.createdBy?.name ?? 'Opsvorn'}
          {d.providerName && ` · ${d.providerName}`}
        </span>
      </div>
    </Link>
  );
}

// ------------------------------------------------------------------------------------------ generate

const GENERATE_KINDS: Array<{ value: AiSummaryKind; label: string; description: string }> = [
  { value: 'incident', label: 'Incident summary', description: 'Status, impact, timeline and current hypothesis for one incident, ready to share.' },
  { value: 'postmortem', label: 'Postmortem draft', description: 'Summary, impact, timeline, root cause, what went well and follow-ups.' },
  { value: 'handoff', label: 'On-call handoff', description: 'Open incidents, noisy alerts, monitors with problems and who is on call next.' },
  { value: 'alert_storm', label: 'Alert storm', description: 'Groups a burst of alerts by service and cause, and says which ones to silence.' },
];

export function GenerateModal({ onClose, initialKind = 'incident', initialRef = '' }: { onClose: () => void; initialKind?: AiSummaryKind; initialRef?: string }) {
  const navigate = useNavigate();
  const [kind, setKind] = useState<AiSummaryKind>(initialKind);
  const [ref, setRef] = useState(initialRef);
  const [hours, setHours] = useState<number | null>(null);
  const [save, setSave] = useState(true);
  const [result, setResult] = useState<AiSummary | null>(null);
  const needsRef = kind === 'incident' || kind === 'postmortem';
  const incidents = useIncidentList({ limit: 30 }, { enabled: needsRef });
  const options = useMemo(
    () => (incidents.data ?? []).map((i) => ({ value: i.key, label: `${i.key} · ${i.title}${i.status === 'resolved' ? ' (resolved)' : ''}` })),
    [incidents.data],
  );
  const defaultHours = kind === 'handoff' ? 12 : 2;
  const run = useAction(() => aiApi.summary({ kind, ref: needsRef ? ref : undefined, hours: needsRef ? undefined : (hours ?? defaultHours), save }), {
    invalidate: [['assistant', 'documents'], ['assistant', 'usage']],
    onSuccess: (s) => setResult(s),
  });
  const ready = !needsRef || Boolean(ref);
  const current = GENERATE_KINDS.find((k) => k.value === kind)!;
  return (
    <Modal
      open
      onClose={onClose}
      size={result ? 'xl' : 'md'}
      title={result ? result.title : 'Generate a document'}
      description={result ? undefined : 'Built from live incidents, alerts, monitors and on-call data. Nothing is posted anywhere.'}
      footer={
        result ? (
          <>
            <Button variant="ghost" onClick={() => setResult(null)}>
              Back
            </Button>
            <Button
              icon={<ClipboardCopy />}
              onClick={async () => {
                if (await copyText(result.markdown)) toast.success('Copied as Markdown');
              }}
            >
              Copy Markdown
            </Button>
            {result.documentId && (
              <Button
                variant="primary"
                onClick={() => {
                  onClose();
                  navigate(`/assistant/documents/${result.documentId}`);
                }}
              >
                Open document
              </Button>
            )}
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Sparkles />} loading={run.isPending} disabled={!ready} onClick={() => run.mutate()}>
              Generate
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div>
          <div className="mb-3 flex items-center gap-3 text-[12px] text-zinc-500">
            <ProviderBadge provider={result.provider} />
            {result.documentId ? <span>Saved to documents</span> : <span>Not saved</span>}
          </div>
          <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3">
            <AnswerMarkdown source={result.markdown} citations={result.citations} />
            {result.citations.length > 0 && <Sources citations={result.citations} onNavigate={onClose} />}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-2">
            {GENERATE_KINDS.map((k) => (
              <button
                key={k.value}
                type="button"
                onClick={() => setKind(k.value)}
                className={clsx(
                  'cursor-pointer rounded-lg border px-3 py-2 text-left transition-colors',
                  kind === k.value ? 'border-accent-500/60 bg-accent-500/[0.07]' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-800/30',
                )}
              >
                <div className={clsx('text-[12.5px] font-medium', kind === k.value ? 'text-zinc-50' : 'text-zinc-300')}>{k.label}</div>
              </button>
            ))}
          </div>
          <p className="-mt-1 text-[12px] text-zinc-500">{current.description}</p>
          {needsRef ? (
            <Field label="Incident" required>
              <Select
                value={ref}
                onChange={(e) => setRef(e.target.value)}
                placeholder={incidents.isLoading ? 'Loading incidents…' : options.length ? 'Choose an incident' : 'No incidents yet'}
                options={options}
              />
            </Field>
          ) : (
            <Field label="Look back" hint={kind === 'handoff' ? 'Usually the length of a shift.' : 'How far back to group alerts.'}>
              <NumberInput value={hours ?? defaultHours} onChange={(v) => setHours(v)} min={1} max={168} suffix="hours" />
            </Field>
          )}
          <Toggle checked={save} onChange={setSave} label="Save to documents" description="Keep it under Assistant → Documents so others can find and edit it." />
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------ detail

export function DocumentPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const q = useDocument(id);
  const d = q.data;
  const user = useUser();
  const navigate = useNavigate();
  useDocumentTitle(d ? `${d.title} · Documents` : 'Document');
  const editing = params.get('edit') === '1';
  const canEdit = Boolean(d && (d.createdBy?.id === user.id || hasRole(user, 'admin')));
  const remove = useAction(() => aiApi.deleteDocument(id!), {
    invalidate: [['assistant', 'documents']],
    success: 'Document deleted',
    onSuccess: () => navigate('/assistant/documents', { replace: true }),
  });
  if (q.isLoading) return <LoadingState label="Loading document" />;
  if (q.error || !d)
    return (
      <div>
        <PageHeader title="Document" back={{ to: '/assistant/documents', label: 'Documents' }} />
        <ErrorState error={q.error ?? new Error('Document not found')} onRetry={() => void q.refetch()} />
      </div>
    );
  const setEditing = (on: boolean) => setParams(on ? { edit: '1' } : {}, { replace: true });
  if (editing && canEdit) return <DocumentEditor d={d} onDone={() => setEditing(false)} />;
  return (
    <div>
      <PageHeader
        back={{ to: '/assistant/documents', label: 'Documents' }}
        title={d.title}
        meta={
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-zinc-500">
            <KindBadge kind={d.kind} />
            <span>
              {d.createdBy ? `By ${d.createdBy.name}` : 'Generated by Opsvorn'} · {formatDateTime(d.createdAt)}
            </span>
            {d.updatedAt - d.createdAt > 60_000 && <span>edited {relativeTime(d.updatedAt)}</span>}
            {d.providerName && <span>Written with {d.providerName}</span>}
          </div>
        }
        actions={
          <>
            {d.conversationId && (
              <ButtonLink size="sm" variant="ghost" icon={<MessageSquareText />} to={`/assistant/c/${d.conversationId}`}>
                Conversation
              </ButtonLink>
            )}
            <Button
              size="sm"
              icon={<ClipboardCopy />}
              onClick={async () => {
                if (await copyText(d.markdown)) toast.success('Copied as Markdown');
              }}
            >
              Copy
            </Button>
            {canEdit && (
              <>
                <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Trash2 />}
                  loading={remove.isPending}
                  aria-label="Delete document"
                  onClick={async () => {
                    if (await confirmDialog({ title: 'Delete this document?', message: `"${d.title}" is deleted for everyone.`, confirmLabel: 'Delete' })) remove.mutate();
                  }}
                />
              </>
            )}
          </>
        }
      />
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <Card className="min-w-0 px-6 py-5">
          {d.markdown.trim() ? (
            <AnswerMarkdown source={d.markdown} citations={d.citations} className="text-[13.5px]" />
          ) : (
            <EmptyState
              compact
              icon={<FileText />}
              title="This notebook is empty"
              action={
                canEdit ? (
                  <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                    Start writing
                  </Button>
                ) : undefined
              }
            />
          )}
        </Card>
        {d.citations.length > 0 && (
          <div className="min-w-0">
            <Sources citations={d.citations} compact />
          </div>
        )}
      </div>
    </div>
  );
}

function DocumentEditor({ d, onDone }: { d: AiDocument; onDone: () => void }) {
  const [title, setTitle] = useState(d.title);
  const [markdown, setMarkdown] = useState(d.markdown);
  const dirty = title !== d.title || markdown !== d.markdown;
  const save = useAction(() => aiApi.updateDocument(d.id, { title: title.trim(), markdown }), {
    invalidate: [['assistant', 'documents'], ['assistant', 'document', d.id]],
    success: 'Saved',
    onSuccess: onDone,
  });
  const cancel = async () => {
    if (!dirty || (await confirmDialog({ title: 'Discard your changes?', message: 'Your edits to this document are lost.', confirmLabel: 'Discard' }))) onDone();
  };
  return (
    <div>
      <PageHeader
        back={{ to: '/assistant/documents', label: 'Documents' }}
        title="Edit document"
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={() => void cancel()}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" loading={save.isPending} disabled={!title.trim() || !dirty} onClick={() => save.mutate()}>
              Save
            </Button>
          </>
        }
      />
      <div className="flex max-w-4xl flex-col gap-4">
        <Field label="Title" required>
          <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Content" hint="Markdown. Citations like [1] keep linking to their sources.">
          <MarkdownEditor value={markdown} onChange={setMarkdown} rows={22} autoFocus onSubmit={() => dirty && title.trim() && save.mutate()} mono />
        </Field>
      </div>
    </div>
  );
}

