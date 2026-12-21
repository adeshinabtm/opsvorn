import { Copy, Library, MessageSquareText, MoreHorizontal, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import type { AiPrompt } from '@shared/assistant';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Field, Input, SearchInput, SegmentedControl, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { hasRole, useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { PROMPT_CATEGORIES, aiApi, usePrompts, type PromptCategory, type PromptInput } from './api';
import { categoryLabel } from './chat';
import { AssistantNav } from './util';

export function PromptsPage() {
  useDocumentTitle('Prompt library · Assistant');
  const prompts = usePrompts();
  const responder = useCan('responder');
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [editing, setEditing] = useState<{ prompt?: AiPrompt; copy?: boolean } | null>(null);
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = (prompts.data ?? []).filter(
      (p) => (!category || p.category === category) && (!needle || `${p.title} ${p.description} ${p.prompt}`.toLowerCase().includes(needle)),
    );
    const order = [...PROMPT_CATEGORIES, ...new Set(list.map((p) => p.category))];
    return [...new Set(order)].map((c) => ({ category: c, items: list.filter((p) => p.category === c) })).filter((g) => g.items.length);
  }, [prompts.data, q, category]);
  return (
    <div>
      <PageHeader
        icon={<Library />}
        title="Prompt library"
        description="Questions your team asks often. Built-in prompts cover triage, investigation and on-call; save your own for runbooks and recurring reports."
        actions={
          responder ? (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
              New prompt
            </Button>
          ) : undefined
        }
        className="mb-4"
      />
      <AssistantNav />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search prompts…" className="w-full sm:w-72" />
        <SegmentedControl
          size="sm"
          value={category}
          onChange={setCategory}
          options={[{ value: '', label: 'All' }, ...PROMPT_CATEGORIES.map((c) => ({ value: c as string, label: categoryLabel(c) }))]}
        />
      </div>
      {prompts.isLoading ? (
        <LoadingState />
      ) : prompts.error ? (
        <ErrorState error={prompts.error} onRetry={() => void prompts.refetch()} />
      ) : !groups.length ? (
        <Card>
          <EmptyState icon={<Search />} title="No prompts match" description="Try another search or category." />
        </Card>
      ) : (
        <div className="flex flex-col gap-6">
          {groups.map((g) => (
            <section key={g.category}>
              <h2 className="mb-2 text-[12px] font-medium tracking-wide text-zinc-500 uppercase">
                {categoryLabel(g.category)} <span className="text-zinc-700">{g.items.length}</span>
              </h2>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {g.items.map((p) => (
                  <PromptCard key={p.id} p={p} onEdit={() => setEditing({ prompt: p })} onCopy={() => setEditing({ prompt: p, copy: true })} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      {editing && <PromptModal prompt={editing.prompt} copy={editing.copy} onClose={() => setEditing(null)} />}
    </div>
  );
}

function PromptCard({ p, onEdit, onCopy }: { p: AiPrompt; onEdit: () => void; onCopy: () => void }) {
  const navigate = useNavigate();
  const user = useUser();
  const responder = hasRole(user, 'responder');
  const canEdit = !p.builtin && (p.createdBy?.id === user.id || hasRole(user, 'admin'));
  const remove = useAction(() => aiApi.deletePrompt(p.id), { invalidate: [['assistant', 'prompts']], success: 'Prompt deleted' });
  const use = () => {
    void aiApi.usePrompt(p.id).catch(() => undefined);
    navigate(`/assistant?prompt=${encodeURIComponent(p.prompt)}`);
  };
  return (
    <div className="group flex flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 transition-colors hover:border-zinc-700">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 text-[13.5px] font-semibold text-zinc-100">{p.title}</h3>
        {responder && (
          <Menu
            width="w-44"
            trigger={({ toggle }) => (
              <IconButton label="Prompt actions" size="sm" onClick={toggle} className="-mt-1 -mr-1">
                <MoreHorizontal />
              </IconButton>
            )}
            items={[
              ...(canEdit ? [{ label: 'Edit', icon: <Pencil />, onClick: onEdit }] : []),
              { label: 'Save a copy', icon: <Copy />, onClick: onCopy },
              ...(canEdit
                ? [
                    'divider' as const,
                    {
                      label: 'Delete',
                      icon: <Trash2 />,
                      danger: true,
                      onClick: async () => {
                        if (await confirmDialog({ title: 'Delete this prompt?', message: `"${p.title}" is removed from the library for everyone.`, confirmLabel: 'Delete' }))
                          remove.mutate();
                      },
                    },
                  ]
                : []),
            ]}
          />
        )}
      </div>
      {p.description && <p className="mt-1 text-[12px] leading-relaxed text-zinc-500">{p.description}</p>}
      <button
        type="button"
        onClick={use}
        title="Use in chat"
        className="mt-3 cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-left text-[12.5px] leading-relaxed text-zinc-300 transition-colors hover:border-accent-500/40 hover:text-zinc-100"
      >
        {/* Clamped inside the padding so a fourth line never peeks out. */}
        <span className="line-clamp-3">{p.prompt}</span>
      </button>
      <div className="mt-3 flex items-center gap-2 text-[11px] text-zinc-600">
        {p.builtin ? <Badge tone="neutral">Built-in</Badge> : <span className="truncate">{p.createdBy?.name ?? 'Unknown'} · {relativeTime(p.updatedAt)}</span>}
        {p.uses > 0 && <span>{pluralize(p.uses, 'use')}</span>}
        <Button size="xs" variant="ghost" icon={<MessageSquareText />} className="ml-auto" onClick={use}>
          Use in chat
        </Button>
      </div>
    </div>
  );
}

function PromptModal({ prompt, copy, onClose }: { prompt?: AiPrompt; copy?: boolean; onClose: () => void }) {
  const editingExisting = Boolean(prompt && !copy);
  const [form, setForm] = useState<PromptInput>(() => ({
    title: prompt ? (copy ? `${prompt.title} (copy)`.slice(0, 120) : prompt.title) : '',
    description: prompt?.description ?? '',
    prompt: prompt?.prompt ?? '',
    category: ((PROMPT_CATEGORIES as readonly string[]).includes(prompt?.category ?? '') ? prompt!.category : 'general') as PromptCategory,
  }));
  const set = <K extends keyof PromptInput>(k: K, v: PromptInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const save = useAction(() => (editingExisting ? aiApi.updatePrompt(prompt!.id, form) : aiApi.createPrompt(form)), {
    invalidate: [['assistant', 'prompts']],
    success: editingExisting ? 'Prompt saved' : 'Prompt added to the library',
    onSuccess: onClose,
  });
  const valid = form.title.trim() && form.prompt.trim();
  return (
    <Modal
      open
      onClose={onClose}
      title={editingExisting ? 'Edit prompt' : copy ? 'Save a copy' : 'New prompt'}
      description="Everyone in the workspace can use prompts in the library."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
            {editingExisting ? 'Save' : 'Add to library'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_11rem]">
          <Field label="Title" required>
            <Input autoFocus value={form.title} maxLength={120} onChange={(e) => set('title', e.target.value)} placeholder="Checkout health check" />
          </Field>
          <Field label="Category">
            <Select
              value={form.category}
              onChange={(e) => set('category', e.target.value as PromptCategory)}
              options={PROMPT_CATEGORIES.map((c) => ({ value: c, label: categoryLabel(c) }))}
            />
          </Field>
        </div>
        <Field label="Description" hint="One line shown in the library and the composer.">
          <Input value={form.description} maxLength={500} onChange={(e) => set('description', e.target.value)} placeholder="Error rate, latency and recent deploys for checkout" />
        </Field>
        <Field label="Prompt" required aside={<span className="text-[11px] text-zinc-600 tabular-nums">{form.prompt.length} / 4000</span>}>
          <Textarea
            rows={5}
            value={form.prompt}
            maxLength={4000}
            onChange={(e) => set('prompt', e.target.value)}
            placeholder="How is checkout doing? Error rate and p95 latency over the last hour, plus anything deployed today."
          />
        </Field>
      </form>
    </Modal>
  );
}
