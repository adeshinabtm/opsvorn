// Subscribing from the public page, confirming a subscription, and managing one from an emailed link.
import type { PublicStatusPayload, SubscriberType } from '@shared/statuspages';
import { clsx } from 'clsx';
import { Bell, Check, CheckCircle2, Copy, Hash, Mail, MessageSquareText, Rss, Webhook } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { PublicError, spApi, type ManageView, type SubscribeResult } from '../api';
import { PageDialog, usePublic } from './shared';

type Tab = SubscriberType | 'rss';

const TAB_ICON: Record<Tab, typeof Mail> = { email: Mail, sms: MessageSquareText, webhook: Webhook, slack: Hash, rss: Rss };

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const inputCls =
  'focus-ring block w-full rounded-lg border border-zinc-700 bg-zinc-950/60 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 transition-colors focus:border-(--sp-link)';

export const brandButtonCls =
  'focus-ring inline-flex items-center justify-center gap-1.5 rounded-lg bg-(--sp-brand) px-3.5 py-2 text-sm font-medium text-(--sp-on-brand) shadow-sm transition-[filter] hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-60';

export const quietButtonCls =
  'focus-ring inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900/70 px-3 py-2 text-sm font-medium text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60';

function CopyText({ value, mono = true }: { value: string; mono?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-stretch overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950/60">
      <code className={clsx('min-w-0 flex-1 truncate px-3 py-2 text-xs text-zinc-200', mono ? 'font-mono' : 'font-sans')} title={value}>
        {value}
      </code>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setDone(true);
            window.setTimeout(() => setDone(false), 1500);
          });
        }}
        className="focus-ring grid w-9 place-items-center border-l border-zinc-700 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
        aria-label="Copy"
      >
        {done ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}

function Notice({ tone, children }: { tone: 'ok' | 'error' | 'info'; children: ReactNode }) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={clsx(
        'rounded-lg border px-3 py-2.5 text-sm',
        tone === 'ok' && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
        tone === 'error' && 'border-rose-500/30 bg-rose-500/10 text-rose-300',
        tone === 'info' && 'border-zinc-700 bg-zinc-800/50 text-zinc-300',
      )}
    >
      {children}
    </div>
  );
}

/** "All components" or a chosen subset, grouped like the page. */
function ComponentPicker({
  components,
  value,
  onChange,
}: {
  components: Array<{ id: string; name: string; group: string }>;
  value: string[] | null;
  onChange: (v: string[] | null) => void;
}) {
  const { t } = usePublic();
  const groups = useMemo(() => {
    const out: Array<{ group: string; items: typeof components }> = [];
    for (const c of components) {
      const g = c.group?.trim() ?? '';
      const found = out.find((x) => x.group === g);
      if (found) found.items.push(c);
      else out.push({ group: g, items: [c] });
    }
    return out;
  }, [components]);
  if (!components.length) return null;
  const all = value === null;
  const toggle = (id: string) => {
    const cur = value ?? [];
    onChange(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };
  return (
    <fieldset className="mt-4">
      <legend className="mb-2 text-xs font-medium text-zinc-400">{t('subscribe.components')}</legend>
      <label className="flex cursor-pointer items-center gap-2 text-sm text-zinc-200">
        <input type="checkbox" className="size-4 accent-(--sp-brand)" checked={all} onChange={(e) => onChange(e.target.checked ? null : [])} />
        {t('subscribe.allComponents')}
      </label>
      {!all && (
        <div className="mt-2 max-h-52 space-y-2 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          {groups.map((g) => (
            <div key={g.group || '_'}>
              {g.group && <div className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{g.group}</div>}
              <div className={clsx('space-y-1.5', g.group && 'pl-1')}>
                {g.items.map((c) => (
                  <label key={c.id} className="flex cursor-pointer items-center gap-2 text-sm text-zinc-300">
                    <input type="checkbox" className="size-4 accent-(--sp-brand)" checked={(value ?? []).includes(c.id)} onChange={() => toggle(c.id)} />
                    {c.name}
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </fieldset>
  );
}

export function feedUrls(slug: string) {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return { rss: `${origin}/status/${slug}/history.rss`, atom: `${origin}/status/${slug}/history.atom`, json: `${origin}/status/${slug}/api/v2/summary.json` };
}

export function SubscribeDialog({ open, onClose, page }: { open: boolean; onClose: () => void; page: PublicStatusPayload }) {
  const { t, locale, slug } = usePublic();
  const tabs = useMemo<Tab[]>(() => {
    const list: Tab[] = (['email', 'sms', 'webhook', 'slack'] as const).filter((c) => page.subscriptions[c]);
    if (page.subscriptions.rss) list.push('rss');
    return list;
  }, [page.subscriptions]);
  const [tab, setTab] = useState<Tab>(tabs[0] ?? 'rss');
  const [target, setTarget] = useState('');
  const [components, setComponents] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SubscribeResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(tabs[0] ?? 'rss');
    setTarget('');
    setComponents(null);
    setError(null);
    setResult(null);
  }, [open, tabs]);

  const pickable = useMemo(() => page.components.map((c) => ({ id: c.id, name: c.name, group: c.group })), [page.components]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (tab === 'rss') return;
    if (components && !components.length) {
      setError(t('subscribe.components'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setResult(await spApi.subscribe(slug, { type: tab, target: target.trim(), componentIds: components ?? [], locale }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const label: Record<SubscriberType, string> = {
    email: t('subscribe.emailLabel'),
    sms: t('subscribe.phoneLabel'),
    webhook: t('subscribe.webhookLabel'),
    slack: t('subscribe.slackLabel'),
  };
  const placeholder: Record<SubscriberType, string> = {
    email: 'you@example.com',
    sms: '+1 415 555 0123',
    webhook: 'https://example.com/hooks/status',
    slack: 'https://hooks.slack.com/services/…',
  };
  const feeds = feedUrls(slug);

  return (
    <PageDialog open={open} onClose={onClose} title={t('subscribe.title')} labelledBy="sp-subscribe-title">
      {result ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-400" />
            <p className="text-sm text-zinc-200">
              {result.status === 'pending' ? (result.type === 'sms' ? t('subscribe.checkSms') : t('subscribe.checkEmail')) : t('subscribe.active')}
            </p>
          </div>
          {result.status === 'active' && result.secret && (
            <div className="space-y-2">
              <p className="text-xs text-zinc-400">{t('subscribe.secret')}</p>
              <CopyText value={result.secret} />
            </div>
          )}
          {result.status === 'active' && (
            <a className="sp-link inline-block text-sm" href={result.manageUrl}>
              {t('subscribe.manage')} →
            </a>
          )}
        </div>
      ) : (
        <>
          <p className="text-sm text-zinc-400">{t('subscribe.description')}</p>
          {tabs.length > 1 && (
            <div className="mt-4 flex flex-wrap gap-1 rounded-lg border border-zinc-800 bg-zinc-950/50 p-1" role="tablist">
              {tabs.map((k) => {
                const Icon = TAB_ICON[k];
                return (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={tab === k}
                    onClick={() => {
                      setTab(k);
                      setError(null);
                      setTarget('');
                    }}
                    className={clsx(
                      'focus-ring inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                      tab === k ? 'bg-zinc-800 text-zinc-100 shadow-sm' : 'text-zinc-500 hover:text-zinc-300',
                    )}
                  >
                    <Icon className="size-3.5" />
                    {t(`subscribe.${k}`)}
                  </button>
                );
              })}
            </div>
          )}
          {tab === 'rss' ? (
            <div className="mt-4 space-y-3">
              <p className="text-sm text-zinc-400">{t('subscribe.feeds')}</p>
              <div className="space-y-2">
                <div className="text-[11px] font-medium text-zinc-500">RSS</div>
                <CopyText value={feeds.rss} />
                <div className="text-[11px] font-medium text-zinc-500">Atom</div>
                <CopyText value={feeds.atom} />
                <div className="text-[11px] font-medium text-zinc-500">JSON (Statuspage API v2)</div>
                <CopyText value={feeds.json} />
              </div>
            </div>
          ) : (
            <form className="mt-4" onSubmit={(e) => void submit(e)}>
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-zinc-400">{label[tab]}</span>
                <input
                  className={inputCls}
                  type={tab === 'email' ? 'email' : tab === 'sms' ? 'tel' : 'url'}
                  inputMode={tab === 'sms' ? 'tel' : undefined}
                  autoComplete={tab === 'email' ? 'email' : tab === 'sms' ? 'tel' : 'off'}
                  placeholder={placeholder[tab]}
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  required
                  autoFocus
                />
              </label>
              <ComponentPicker components={pickable} value={components} onChange={setComponents} />
              {error && (
                <div className="mt-4">
                  <Notice tone="error">{error}</Notice>
                </div>
              )}
              <div className="mt-5 flex justify-end">
                <button type="submit" className={brandButtonCls} disabled={busy || !target.trim()}>
                  <Bell className="size-4" />
                  {t('subscribe.submit')}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </PageDialog>
  );
}

/** A focused card used by the confirm and manage views. */
function TokenCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mx-auto mt-8 w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 shadow-xl shadow-black/20">
      <h2 className="text-lg font-semibold text-zinc-50">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

const TYPE_ICON: Record<SubscriberType, typeof Mail> = { email: Mail, sms: MessageSquareText, webhook: Webhook, slack: Hash };

function ManagePanel({ token, view, onChange, flash }: { token: string; view: ManageView; onChange: (v: ManageView) => void; flash?: string | null }) {
  const { t, locale } = usePublic();
  const [components, setComponents] = useState<string[] | null>(view.componentIds.length ? view.componentIds : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(flash ? { tone: 'ok', text: flash } : null);
  const Icon = TYPE_ICON[view.type] ?? Mail;

  const run = async (key: string, fn: () => Promise<ManageView>, ok: string) => {
    setBusy(key);
    setNotice(null);
    try {
      const next = await fn();
      onChange(next);
      setComponents(next.componentIds.length ? next.componentIds : null);
      setNotice({ tone: 'ok', text: ok });
    } catch (e) {
      setNotice({ tone: 'error', text: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  const active = view.status === 'active';
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2.5">
        <Icon className="size-4 shrink-0 text-zinc-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-xs text-zinc-200">{view.target}</div>
          <div className="text-[11px] text-zinc-500">{t(`subscribe.${view.type}`)}</div>
        </div>
        <span title={view.status} className={clsx('size-2 shrink-0 rounded-full', active ? 'bg-emerald-400' : view.status === 'pending' ? 'bg-amber-400' : 'bg-zinc-500')} />
      </div>
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {active ? (
        <>
          <ComponentPicker components={view.components} value={components} onChange={setComponents} />
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              className={quietButtonCls}
              disabled={busy !== null}
              onClick={() => void run('unsubscribe', () => spApi.unsubscribe(token), t('manage.unsubscribed'))}
            >
              {t('manage.unsubscribe')}
            </button>
            <button
              type="button"
              className={brandButtonCls}
              disabled={busy !== null || (components !== null && !components.length)}
              onClick={() => void run('save', () => spApi.saveSubscription(token, { componentIds: components ?? [], locale }), t('manage.saved'))}
            >
              {t('manage.save')}
            </button>
          </div>
        </>
      ) : view.status === 'unsubscribed' || view.status === 'disabled' ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {!notice && <p className="text-sm text-zinc-400">{t('manage.unsubscribed')}</p>}
          <button
            type="button"
            className={brandButtonCls}
            disabled={busy !== null}
            onClick={() => void run('resubscribe', () => spApi.resubscribe(token), t('subscribe.active'))}
          >
            {t('manage.resubscribe')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function ConfirmView({ token, pageTitle }: { token: string; pageTitle: string }) {
  const { t, link } = usePublic();
  const [view, setView] = useState<ManageView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setView(await spApi.confirm(token));
    } catch (e) {
      setError(e instanceof PublicError && e.status === 404 ? t('manage.invalid') : errorText(e));
    } finally {
      setBusy(false);
    }
  }, [token, t]);

  return (
    <TokenCard title={view ? t('manage.title') : t('confirm.title')}>
      {view ? (
        <ManagePanel token={token} view={view} onChange={setView} flash={t('confirm.done')} />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-zinc-400">{t('confirm.body', { page: pageTitle })}</p>
          {error && <Notice tone="error">{error}</Notice>}
          <button type="button" className={brandButtonCls} disabled={busy} onClick={() => void confirm()}>
            <CheckCircle2 className="size-4" />
            {t('confirm.button')}
          </button>
        </div>
      )}
      <Link to={link()} className="sp-link mt-6 inline-block text-xs">
        ← {t('nav.back')}
      </Link>
    </TokenCard>
  );
}

export function ManageSubscriptionView({ token }: { token: string }) {
  const { t, link } = usePublic();
  const [view, setView] = useState<ManageView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    spApi
      .subscription(token)
      .then((v) => live && setView(v))
      .catch((e: unknown) => live && setError(e instanceof PublicError && e.status === 404 ? t('manage.invalid') : errorText(e)));
    return () => {
      live = false;
    };
  }, [token, t]);
  return (
    <TokenCard title={t('manage.title')}>
      {error ? (
        <Notice tone="error">{error}</Notice>
      ) : view ? (
        <ManagePanel token={token} view={view} onChange={setView} />
      ) : (
        <div className="h-24 animate-pulse rounded-lg bg-zinc-800/40" />
      )}
      <Link to={link()} className="sp-link mt-6 inline-block text-xs">
        ← {t('nav.back')}
      </Link>
    </TokenCard>
  );
}
