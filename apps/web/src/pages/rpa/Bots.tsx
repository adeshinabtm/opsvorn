import { clsx } from 'clsx';
import { Bot, Code, FileJson, Globe, LayoutTemplate, Plus, Receipt, Scale, Shield, Siren, Table as TableIcon, Tag, Plug, Upload } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { flattenSteps, needsBrowser, type RpaBotListItem, type RpaTemplate } from '@shared/rpa';
import { EmptyState, PageHeader, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, SegmentedControl, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { relativeTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { rpaApi, useRpaBots, useRpaTemplates, type BotExport } from './api';
import { BotIcon, DailyBars, RpaNav, RunStatusBadge, TRIGGER_TYPE_META, formatRate, readText, successTone } from './parts';

type Filter = 'all' | 'enabled' | 'failing' | 'disabled';

export default function Bots() {
  useDocumentTitle('RPA bots');
  const bots = useRpaBots();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const canEdit = useCan('responder');
  const open = params.get('new') === '1';
  const setOpen = (v: boolean) => {
    const next = new URLSearchParams(params);
    if (v) next.set('new', '1');
    else next.delete('new');
    setParams(next, { replace: true });
  };

  const counts = useMemo(() => {
    const list = bots.data ?? [];
    return {
      all: list.length,
      enabled: list.filter((b) => b.enabled).length,
      failing: list.filter(isFailing).length,
      disabled: list.filter((b) => !b.enabled).length,
    };
  }, [bots.data]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (bots.data ?? []).filter((b) => {
      if (filter === 'enabled' && !b.enabled) return false;
      if (filter === 'disabled' && b.enabled) return false;
      if (filter === 'failing' && !isFailing(b)) return false;
      if (!q) return true;
      return [b.name, b.description, b.ownerTeam, b.serviceName ?? '', ...b.tags].some((s) => s.toLowerCase().includes(q));
    });
  }, [bots.data, search, filter]);

  return (
    <div>
      <PageHeader
        icon={<Bot />}
        title="RPA bots"
        description="Every bot, its published version, triggers and recent health."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>
              New bot
            </Button>
          )
        }
      />
      <RpaNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search bots, teams, tags…" className="sm:w-72" />
        <SegmentedControl<Filter>
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: counts.all },
            { value: 'enabled', label: 'Enabled', count: counts.enabled },
            { value: 'failing', label: 'Failing', count: counts.failing },
            { value: 'disabled', label: 'Disabled', count: counts.disabled },
          ]}
        />
      </div>
      <Card>
        <QueryState query={bots}>
          {(list) =>
            list.length === 0 ? (
              <EmptyState
                icon={<Bot />}
                title="No bots yet"
                description="A bot is a list of steps — open pages, fill forms, read tables, call APIs, ask for approval — that runs on a schedule, a webhook or an alert."
                action={
                  canEdit && (
                    <>
                      <ButtonLink to="/rpa/templates" variant="primary" icon={<LayoutTemplate />}>
                        Start from a template
                      </ButtonLink>
                      <Button icon={<Plus />} onClick={() => setOpen(true)}>
                        Blank bot
                      </Button>
                    </>
                  )
                }
              />
            ) : shown.length === 0 ? (
              <EmptyState compact title="No bots match" description="Try another search or filter." />
            ) : (
              <BotTable bots={shown} />
            )
          }
        </QueryState>
      </Card>
      {canEdit && <NewBotModal open={open} onClose={() => setOpen(false)} />}
    </div>
  );
}

function isFailing(b: RpaBotListItem) {
  return b.lastRun?.status === 'failed' || b.lastRun?.status === 'timed_out';
}

function BotTable({ bots }: { bots: RpaBotListItem[] }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Bot</TH>
        <TH>Version</TH>
        <TH>Triggers</TH>
        <TH>Last run</TH>
        <TH>Last 14 days</TH>
        <TH className="text-right">Success</TH>
        <TH>Next run</TH>
      </THead>
      <tbody>
        {bots.map((b) => (
          <TR key={b.id} onClick={() => navigate(`/rpa/bots/${b.id}`)}>
            <TD className="max-w-[26rem]">
              <div className="flex items-center gap-3">
                <BotIcon bot={b} />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Link to={`/rpa/bots/${b.id}`} onClick={(e) => e.stopPropagation()} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                      {b.name}
                    </Link>
                    {!b.enabled && <Badge tone="slate">Disabled</Badge>}
                    {b.pendingApprovals > 0 && (
                      <Badge tone="amber" title="Runs waiting for a decision">
                        {b.pendingApprovals} to approve
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-zinc-500">
                    <span className="inline-flex items-center gap-1">
                      {b.kind === 'api' ? <Code className="size-3" /> : <Globe className="size-3" />}
                      {b.kind === 'api' ? 'API' : 'Browser'}
                    </span>
                    <span>·</span>
                    <span>{pluralize(b.stepCount, 'step')}</span>
                    {b.ownerTeam && (
                      <>
                        <span>·</span>
                        <span className="truncate">{b.ownerTeam}</span>
                      </>
                    )}
                    {b.tags.slice(0, 2).map((t) => (
                      <span key={t} className="rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            </TD>
            <TD>
              {b.publishedVersion ? (
                <div className="flex items-center gap-1.5">
                  <span className="tabular text-zinc-200">v{b.publishedVersion}</span>
                  {b.draftChanged && (
                    <Badge tone="accent" title="The draft has changes that are not published yet">
                      draft
                    </Badge>
                  )}
                </div>
              ) : (
                <Badge tone="neutral" title="Publish the draft so triggers can run it">
                  Not published
                </Badge>
              )}
            </TD>
            <TD>
              <div className="flex items-center gap-1">
                {b.triggers.length === 0 && <span className="text-xs text-zinc-600">Manual only</span>}
                {b.triggers.map((t) => {
                  const Icon = TRIGGER_TYPE_META[t.type].icon;
                  return (
                    <span
                      key={t.id}
                      title={`${t.label}${t.enabled ? '' : ' (off)'}`}
                      className={clsx('flex size-6 items-center justify-center rounded-md ring-1 ring-inset', t.enabled ? 'bg-zinc-800 text-zinc-300 ring-zinc-700' : 'text-zinc-600 ring-zinc-800')}
                    >
                      <Icon className="size-3.5" />
                    </span>
                  );
                })}
              </div>
            </TD>
            <TD>
              {b.lastRun ? (
                <div className="flex flex-col items-start gap-0.5">
                  <RunStatusBadge status={b.lastRun.status} />
                  <span className="text-[11px] text-zinc-500">{relativeTime(b.lastRun.at)}</span>
                </div>
              ) : (
                <span className="text-xs text-zinc-600">Never run</span>
              )}
            </TD>
            <TD>
              <DailyBars daily={b.daily} />
            </TD>
            <TD className="text-right">
              <div className={clsx('tabular font-medium', successTone(b.stats.successRate))}>{formatRate(b.stats.successRate)}</div>
              <div className="tabular text-[11px] text-zinc-500">{pluralize(b.stats.runs, 'run')}</div>
            </TD>
            <TD className="text-xs text-zinc-400">{b.nextRunAt ? relativeTime(b.nextRunAt) : <span className="text-zinc-600">—</span>}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

// ------------------------------------------------------------------ new bot

type Mode = 'template' | 'blank' | 'import';

export const TEMPLATE_ICONS: Record<string, ReactNode> = {
  receipt: <Receipt />,
  scale: <Scale />,
  tag: <Tag />,
  shield: <Shield />,
  table: <TableIcon />,
  siren: <Siren />,
  plug: <Plug />,
};

export function NewBotModal({ open, onClose, templateId }: { open: boolean; onClose: () => void; templateId?: string }) {
  const navigate = useNavigate();
  const templates = useRpaTemplates();
  const [mode, setMode] = useState<Mode>(templateId ? 'template' : 'blank');
  const [selected, setSelected] = useState<string | null>(templateId ?? null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [ownerTeam, setOwnerTeam] = useState('');
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const template = templates.data?.find((t) => t.id === selected);

  const reset = () => {
    setName('');
    setDescription('');
    setOwnerTeam('');
    setJson('');
    setError(null);
  };
  const close = () => {
    reset();
    onClose();
  };

  const create = useAction(
    () =>
      rpaApi.createBot({
        name: name.trim() || template?.name || 'New bot',
        description: description.trim() || (mode === 'template' ? template?.description : undefined),
        ownerTeam: ownerTeam.trim() || undefined,
        templateId: mode === 'template' ? (selected ?? undefined) : undefined,
      }),
    {
      invalidate: [['rpa']],
      success: (b) => `Created ${b.name}`,
      onSuccess: (b) => {
        close();
        navigate(`/rpa/bots/${b.id}?tab=designer`);
      },
    },
  );

  const importBot = useAction(
    async () => {
      let doc: BotExport;
      try {
        doc = JSON.parse(json) as BotExport;
      } catch {
        throw new Error('This is not valid JSON. Paste the file exported from a bot (Export → JSON).');
      }
      if (name.trim() && doc.bot) doc = { ...doc, bot: { ...doc.bot, name: name.trim() } };
      return rpaApi.importBot(doc);
    },
    {
      invalidate: [['rpa']],
      silent: true,
      onError: (e) => setError(errorMessage(e)),
      onSuccess: (res) => {
        close();
        toast.success(`Imported ${res.bot.name}`, {
          description: [
            res.warnings.length ? res.warnings.join(' ') : null,
            res.tokens.length ? `${res.tokens.length} webhook trigger(s) got new secret URLs — see the Triggers tab.` : null,
          ]
            .filter(Boolean)
            .join(' '),
          duration: 8000,
        });
        navigate(`/rpa/bots/${res.bot.id}`);
      },
    },
  );

  const submit = () => {
    setError(null);
    if (mode === 'import') importBot.mutate();
    else create.mutate();
  };
  const busy = create.isPending || importBot.isPending;
  const disabled = (mode === 'template' && !selected) || (mode === 'import' && !json.trim()) || (mode === 'blank' && !name.trim());

  return (
    <Modal
      open={open}
      onClose={close}
      title="New bot"
      description="Bots are drafts until you publish them; only published versions run from triggers."
      icon={<Bot />}
      size="xl"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={disabled} onClick={submit}>
            {mode === 'import' ? 'Import bot' : 'Create bot'}
          </Button>
        </>
      }
    >
      <SegmentedControl<Mode>
        value={mode}
        onChange={(m) => {
          setMode(m);
          setError(null);
        }}
        options={[
          { value: 'blank', label: 'Blank bot', icon: <Plus /> },
          { value: 'template', label: 'From a template', icon: <LayoutTemplate /> },
          { value: 'import', label: 'Import JSON', icon: <FileJson /> },
        ]}
        className="mb-4"
      />
      {mode === 'template' && (
        <div className="mb-4 grid max-h-[22rem] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
          {(templates.data ?? []).map((t) => (
            <TemplateCard key={t.id} template={t} selected={selected === t.id} onSelect={() => setSelected(t.id)} />
          ))}
        </div>
      )}
      {mode === 'import' ? (
        <div className="flex flex-col gap-3">
          <Field
            label="Exported bot (JSON)"
            hint="Webhook triggers get new secret URLs; vault entries, datasets and channels are matched by name and must exist here."
            aside={
              <>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (f) setJson(await readText(f));
                    e.target.value = '';
                  }}
                />
                <Button size="xs" variant="ghost" icon={<Upload />} onClick={() => fileRef.current?.click()}>
                  Choose file
                </Button>
              </>
            }
          >
            <Textarea mono rows={10} value={json} onChange={(e) => setJson(e.target.value)} placeholder='{ "format": "opsvorn.rpa.bot", "version": 1, "bot": { … } }' />
          </Field>
          <Field label="Name (optional)" hint="Leave empty to keep the exported name.">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required={mode === 'blank'}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={template?.name ?? 'Download monthly payouts'} />
          </Field>
          <Field label="Owner team">
            <Input value={ownerTeam} onChange={(e) => setOwnerTeam(e.target.value)} placeholder="Finance ops" />
          </Field>
          <Field label="Description" className="sm:col-span-2">
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={template?.description ?? 'What the bot does and for whom'} />
          </Field>
        </div>
      )}
      {error && <p className="mt-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}
    </Modal>
  );
}

export function TemplateCard({ template, selected, onSelect }: { template: RpaTemplate; selected?: boolean; onSelect: () => void }) {
  const steps = flattenSteps(template.definition.steps).length;
  const api = !needsBrowser(template.definition);
  return (
    <button
      type="button"
      onClick={onSelect}
      className={clsx(
        'flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left transition-colors',
        selected ? 'border-accent-500/70 bg-accent-500/[0.07] ring-1 ring-accent-500/40' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900/70',
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 [&_svg]:size-4">{TEMPLATE_ICONS[template.icon] ?? <Bot />}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium text-zinc-100">{template.name}</span>
        </span>
        <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-zinc-500">{template.description}</span>
        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{template.category}</Badge>
          <Badge tone={api ? 'violet' : 'sky'}>{api ? 'API' : 'Browser'}</Badge>
          <span className="text-[11px] text-zinc-500">{pluralize(steps, 'step')}</span>
          {template.schedule && <span className="text-[11px] text-zinc-500">· schedule included (off)</span>}
        </span>
      </span>
    </button>
  );
}
