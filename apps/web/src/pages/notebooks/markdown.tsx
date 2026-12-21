// Notebook Markdown, drawn from the shared parser (the same AST the server turns into report
// emails and shared pages): headings with outline anchors, task lists, callouts and tables.
import { Fragment, useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { CircleAlert, Info, Lightbulb, MessageSquareWarning, OctagonAlert, type LucideIcon } from 'lucide-react';
import { parseInline, parseMarkdown, type MdBlock, type MdCallout, type MdInline } from '@shared/notebooks';

const linkClass = 'text-accent-300 underline decoration-accent-500/40 underline-offset-2 transition-colors hover:text-accent-200 hover:decoration-accent-300';

function scrollToAnchor(e: React.MouseEvent, href: string) {
  const el = document.getElementById(decodeURIComponent(href.slice(1)));
  if (!el) return;
  e.preventDefault();
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  history.replaceState(null, '', href);
}

function MdLink({ href, children }: { href: string; children: ReactNode }) {
  if (href.startsWith('#'))
    return (
      <a href={href} onClick={(e) => scrollToAnchor(e, href)} className={linkClass}>
        {children}
      </a>
    );
  if (href.startsWith('/'))
    return (
      <Link to={href} className={linkClass}>
        {children}
      </Link>
    );
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={linkClass}>
      {children}
    </a>
  );
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "@Display Name" for the given users, longest name first (the server's mention rule). */
function mentionPattern(names: string[]): RegExp | null {
  const alts = [...new Set(names.map((n) => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length).map(escapeRe);
  return alts.length ? new RegExp(`(?<![\\p{L}\\p{N}_])@(?:${alts.join('|')})(?![\\p{L}\\p{N}_])`, 'giu') : null;
}

function highlightMentions(text: string, re: RegExp, key: string): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    out.push(
      <span key={`${key}.m${at}`} className="rounded bg-accent-500/15 px-0.5 font-medium text-accent-200">
        {m[0]}
      </span>,
    );
    last = at + m[0].length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function inlineNodes(nodes: MdInline[], key: string, mentions: RegExp | null = null): ReactNode[] {
  return nodes.map((n, i) => {
    const k = `${key}.${i}`;
    switch (n.t) {
      case 'text':
        return <Fragment key={k}>{mentions ? highlightMentions(n.v, mentions, k) : n.v}</Fragment>;
      case 'code':
        return (
          <code key={k} className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[0.85em] text-zinc-200">
            {n.v}
          </code>
        );
      case 'strong':
        return (
          <strong key={k} className="font-semibold text-zinc-100">
            {inlineNodes(n.c, k, mentions)}
          </strong>
        );
      case 'em':
        return (
          <em key={k} className="italic">
            {inlineNodes(n.c, k, mentions)}
          </em>
        );
      case 'del':
        return (
          <del key={k} className="text-zinc-500">
            {inlineNodes(n.c, k, mentions)}
          </del>
        );
      case 'link':
        return (
          <MdLink key={k} href={n.href}>
            {inlineNodes(n.c, k, mentions)}
          </MdLink>
        );
      case 'image':
        return <img key={k} src={n.src} alt={n.alt} loading="lazy" className="inline-block max-h-96 max-w-full rounded border border-zinc-800 align-middle" />;
      case 'br':
        return <br key={k} />;
    }
  });
}

export const Inline = ({ text }: { text: string }) => <>{inlineNodes(parseInline(text), 'in')}</>;

const CALLOUT: Record<MdCallout, { label: string; icon: LucideIcon; box: string; title: string }> = {
  note: { label: 'Note', icon: Info, box: 'border-sky-500/70 bg-sky-500/[0.06]', title: 'text-sky-300' },
  tip: { label: 'Tip', icon: Lightbulb, box: 'border-emerald-500/70 bg-emerald-500/[0.06]', title: 'text-emerald-300' },
  important: { label: 'Important', icon: MessageSquareWarning, box: 'border-violet-500/70 bg-violet-500/[0.07]', title: 'text-violet-300' },
  warning: { label: 'Warning', icon: CircleAlert, box: 'border-amber-500/70 bg-amber-500/[0.06]', title: 'text-amber-300' },
  caution: { label: 'Caution', icon: OctagonAlert, box: 'border-rose-500/70 bg-rose-500/[0.07]', title: 'text-rose-300' },
};

const HEADING_CLASS = [
  'text-2xl font-semibold tracking-tight text-zinc-50',
  'text-xl font-semibold tracking-tight text-zinc-50',
  'text-base font-semibold text-zinc-100',
  'text-sm font-semibold text-zinc-100',
  'text-sm font-semibold text-zinc-200',
  'text-xs font-semibold uppercase tracking-wide text-zinc-400',
];

const ALIGN = { left: 'text-left', center: 'text-center', right: 'text-right' } as const;

function blocks(list: MdBlock[], key: string, anchors?: string[]): ReactNode[] {
  let heading = 0;
  return list.map((b, i) => {
    const k = `${key}.${i}`;
    switch (b.t) {
      case 'heading': {
        const level = Math.max(1, Math.min(6, b.level));
        const Tag = `h${level}` as 'h1';
        const id = anchors?.[heading++];
        return (
          <Tag key={k} id={id} className={clsx(HEADING_CLASS[level - 1], 'scroll-mt-24 leading-snug [&:not(:first-child)]:mt-5')}>
            {inlineNodes(parseInline(b.text), k)}
          </Tag>
        );
      }
      case 'paragraph':
        return <p key={k}>{inlineNodes(parseInline(b.text), k)}</p>;
      case 'code':
        return (
          <pre key={k} data-lang={b.lang || undefined} className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950/70 px-3 py-2.5 font-mono text-xs leading-relaxed text-zinc-200">
            <code>{b.text}</code>
          </pre>
        );
      case 'list': {
        const tasks = b.items.some((it) => it.checked !== null);
        const items = b.items.map((it, j) => {
          const only = it.blocks.length === 1 && it.blocks[0]!.t === 'paragraph' ? it.blocks[0] : null;
          const body = only && only.t === 'paragraph' ? inlineNodes(parseInline(only.text), `${k}.${j}`) : <div className="space-y-2">{blocks(it.blocks, `${k}.${j}`)}</div>;
          if (it.checked === null) return <li key={j}>{body}</li>;
          return (
            <li key={j} className="flex list-none items-start gap-2">
              <span
                aria-hidden
                className={clsx(
                  'mt-[3px] grid size-3.5 shrink-0 place-items-center rounded-[3px] border text-[9px] font-bold leading-none',
                  it.checked ? 'border-accent-500 bg-accent-500 text-white' : 'border-zinc-600 bg-zinc-900',
                )}
              >
                {it.checked ? '✓' : ''}
              </span>
              <span className={clsx('min-w-0', it.checked && 'text-zinc-500 line-through decoration-zinc-600')}>{body}</span>
            </li>
          );
        });
        const cls = clsx('space-y-1 marker:text-zinc-500', tasks ? 'pl-1' : b.ordered ? 'list-decimal pl-5' : 'list-disc pl-5');
        return b.ordered ? (
          <ol key={k} start={b.start} className={cls}>
            {items}
          </ol>
        ) : (
          <ul key={k} className={cls}>
            {items}
          </ul>
        );
      }
      case 'quote': {
        if (!b.callout)
          return (
            <blockquote key={k} className="space-y-2 border-l-2 border-zinc-700 pl-3 text-zinc-400">
              {blocks(b.blocks, k)}
            </blockquote>
          );
        const meta = CALLOUT[b.callout];
        const Icon = meta.icon;
        return (
          <div key={k} className={clsx('space-y-1.5 rounded-r-md border-l-2 px-3 py-2', meta.box)}>
            <div className={clsx('flex items-center gap-1.5 text-xs font-semibold', meta.title)}>
              <Icon className="size-3.5" />
              {meta.label}
            </div>
            {blocks(b.blocks, k)}
          </div>
        );
      }
      case 'table':
        return (
          <div key={k} className="overflow-x-auto rounded-md border border-zinc-800">
            <table className="w-full border-collapse text-[13px]">
              {b.head.some((h) => h.trim()) && (
                <thead className="bg-zinc-900/80">
                  <tr>
                    {b.head.map((h, j) => (
                      <th key={j} className={clsx('border-b border-zinc-800 px-3 py-1.5 font-semibold text-zinc-200', ALIGN[b.align[j] ?? 'left'])}>
                        {inlineNodes(parseInline(h), `${k}.h${j}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r} className="border-b border-zinc-800/70 last:border-0">
                    {b.head.map((_, j) => (
                      <td key={j} className={clsx('px-3 py-1.5 align-top', ALIGN[b.align[j] ?? 'left'])}>
                        {inlineNodes(parseInline(row[j] ?? ''), `${k}.${r}.${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'rule':
        return <hr key={k} className="border-zinc-800" />;
    }
  });
}

/** Renders notebook Markdown; `anchors` are the outline ids of its top-level headings, in order. */
export function NotebookMarkdown({ text, anchors, className, compact }: { text: string; anchors?: string[]; className?: string; compact?: boolean }) {
  const parsed = useMemo(() => parseMarkdown(text), [text]);
  return <div className={clsx(compact ? 'space-y-2 text-xs leading-5' : 'space-y-3 text-sm leading-6', 'text-zinc-300', className)}>{blocks(parsed, 'md', anchors)}</div>;
}

/** Comment bodies: inline Markdown with line breaks kept and mentions of `mentions` highlighted. */
export function CommentText({ text, mentions }: { text: string; mentions?: Array<{ name: string }> }) {
  const mentionRe = useMemo(() => mentionPattern((mentions ?? []).map((u) => u.name)), [mentions]);
  return (
    <div className="space-y-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-zinc-300">
      {text.split(/\n{2,}/).map((para, i) => (
        <p key={i}>
          {para.split('\n').map((line, j) => (
            <Fragment key={j}>
              {j > 0 && <br />}
              {inlineNodes(parseInline(line), `c${i}.${j}`, mentionRe)}
            </Fragment>
          ))}
        </p>
      ))}
    </div>
  );
}
