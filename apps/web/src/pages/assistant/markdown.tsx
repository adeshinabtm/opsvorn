// Renders assistant answers: the incidents Markdown parser for blocks, plus [n] citation chips that
// link to the exact explorer view each fact came from. Builds React elements only (never HTML).

import clsx from 'clsx';
import { ArrowUpRight, BookOpen, Check } from 'lucide-react';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import type { AiCitation } from '@shared/assistant';
import { parseMarkdown, safeHref } from '../incidents/markdown';
import { CITATION_ICONS } from './util';

type Block = ReturnType<typeof parseMarkdown>[number];
type Cites = Map<number, AiCitation>;

const LINK_CLASS = 'text-accent-300 underline decoration-accent-500/40 underline-offset-2 hover:text-accent-200 hover:decoration-accent-300';

function MdLink({ href, children }: { href: string; children: ReactNode }) {
  if (href.startsWith('/') || href.startsWith('#'))
    return (
      <Link to={href} className={LINK_CLASS}>
        {children}
      </Link>
    );
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={LINK_CLASS}>
      {children}
    </a>
  );
}

const PEEK_WIDTH = 288;

/** The source behind a citation, shown while its chip is hovered or focused. Fixed to the viewport so scroll areas never clip it. */
function CitationPeek({ refNo, citation, anchor }: { refNo: number; citation: AiCitation; anchor: DOMRect }) {
  const Icon = CITATION_ICONS[citation.kind] ?? BookOpen;
  const left = Math.min(Math.max(8, anchor.left + anchor.width / 2 - PEEK_WIDTH / 2), window.innerWidth - PEEK_WIDTH - 8);
  const below = window.innerHeight - anchor.bottom > 140;
  const pos = below ? { top: anchor.bottom + 6 } : { bottom: window.innerHeight - anchor.top + 6 };
  return createPortal(
    <div
      role="tooltip"
      style={{ ...pos, left, width: PEEK_WIDTH }}
      className="pointer-events-none fixed z-50 animate-pop-in rounded-lg border border-zinc-700/80 bg-zinc-900 p-2.5 shadow-2xl shadow-black/60"
    >
      <div className="flex items-start gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-accent-500/15 text-accent-200 ring-1 ring-accent-500/25">
          <Icon className="size-3.5" />
        </span>
        <div className="min-w-0">
          <div className="text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">
            Source {refNo} · {citation.kind.replace(/_/g, ' ')}
          </div>
          <div className="mt-0.5 line-clamp-2 text-[12.5px] leading-snug font-medium text-zinc-100">{citation.title}</div>
        </div>
      </div>
      <div className="mt-2 flex items-center gap-1.5 border-t border-zinc-800 pt-2 text-[11px] text-zinc-500">
        <span className="min-w-0 truncate font-mono">{citation.url}</span>
        <span className="ml-auto flex shrink-0 items-center gap-0.5 text-accent-300">
          Open <ArrowUpRight className="size-3" />
        </span>
      </div>
    </div>,
    document.body,
  );
}

/** A numbered source marker; links to the view the cited fact came from. */
export function CitationChip({ refNo, citation, onClick }: { refNo: number; citation?: AiCitation; onClick?: () => void }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!anchor) return;
    const hide = () => setAnchor(null);
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [anchor]);
  const cls =
    'mx-px inline-flex h-[15px] min-w-[15px] items-center justify-center rounded px-1 align-[1px] font-mono text-[10px] leading-none font-semibold tabular-nums transition-colors';
  const href = citation ? safeHref(citation.url) : null;
  if (!citation || !href) return <span className={clsx(cls, 'bg-zinc-800 text-zinc-500')}>{refNo}</span>;
  const show = (e: { currentTarget: HTMLElement }) => setAnchor(e.currentTarget.getBoundingClientRect());
  const hide = () => setAnchor(null);
  return (
    <>
      <Link
        to={href}
        onClick={() => {
          hide();
          onClick?.();
        }}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        aria-label={`Source ${refNo}: ${citation.title}`}
        className={clsx(cls, 'bg-accent-500/15 text-accent-200 ring-1 ring-accent-500/30 hover:bg-accent-500/30 hover:text-zinc-50')}
      >
        {refNo}
      </Link>
      {anchor && <CitationPeek refNo={refNo} citation={citation} anchor={anchor} />}
    </>
  );
}

const INLINE_RULES: Array<{ re: RegExp; render: (m: RegExpExecArray, key: string, cites: Cites, onCite?: () => void) => ReactNode }> = [
  {
    re: /^`([^`\n]+)`/,
    render: (m, key) => (
      <code key={key} className="rounded bg-zinc-800/90 px-1 py-px font-mono text-[0.86em] text-zinc-200">
        {m[1]}
      </code>
    ),
  },
  {
    re: /^\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/,
    render: (m, key, cites, onCite) => {
      const href = safeHref(m[2]!);
      return href ? (
        <MdLink key={key} href={href}>
          {renderInline(m[1]!, key, cites, onCite)}
        </MdLink>
      ) : (
        <Fragment key={key}>{renderInline(m[1]!, key, cites, onCite)}</Fragment>
      );
    },
  },
  {
    // [3] or [1, 4]; never a Markdown link.
    re: /^\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/,
    render: (m, key, cites, onCite) => (
      <Fragment key={key}>
        {m[1]!.split(',').map((n) => {
          const ref = Number(n.trim());
          return <CitationChip key={`${key}-${ref}`} refNo={ref} citation={cites.get(ref)} onClick={onCite} />;
        })}
      </Fragment>
    ),
  },
  {
    re: /^https?:\/\/[^\s<>]*[^\s<>().,;:!?'"\]]/,
    render: (m, key) => (
      <MdLink key={key} href={m[0]}>
        {m[0]}
      </MdLink>
    ),
  },
  {
    re: /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/,
    render: (m, key, cites, onCite) => (
      <strong key={key} className="font-semibold text-zinc-100">
        {renderInline(m[2]!, key, cites, onCite)}
      </strong>
    ),
  },
  {
    re: /^~~(?=\S)([\s\S]*?\S)~~/,
    render: (m, key, cites, onCite) => (
      <del key={key} className="text-zinc-500">
        {renderInline(m[1]!, key, cites, onCite)}
      </del>
    ),
  },
  {
    re: /^(\*|_)(?=\S)([\s\S]*?\S)\1(?![\w*])/,
    render: (m, key, cites, onCite) => <em key={key}>{renderInline(m[2]!, key, cites, onCite)}</em>,
  },
];

function renderInline(text: string, keyPrefix: string, cites: Cites, onCite?: () => void): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = '';
  const flush = () => {
    if (!buf) return;
    buf.split('\n').forEach((part, n) => {
      if (n > 0) out.push(<br key={`${keyPrefix}-br${out.length}`} />);
      if (part) out.push(part);
    });
    buf = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length && /[\\`*_[\]()#+\-.!~|>]/.test(text[i + 1]!)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    const prev = i > 0 ? text[i - 1]! : ' ';
    let matched = false;
    if ('`[*_~h'.includes(ch) && !(ch === '_' && /\w/.test(prev)) && !(ch === 'h' && /\w/.test(prev))) {
      const rest = text.slice(i);
      for (const rule of INLINE_RULES) {
        const m = rule.re.exec(rest);
        if (!m) continue;
        flush();
        out.push(rule.render(m, `${keyPrefix}-${out.length}`, cites, onCite));
        i += m[0].length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      buf += ch;
      i++;
    }
  }
  flush();
  return out;
}

const HEADING_CLASS = [
  '',
  'mt-5 mb-2 text-base font-semibold text-zinc-50 first:mt-0',
  'mt-5 mb-2 text-[15px] font-semibold text-zinc-50 first:mt-0',
  'mt-4 mb-1.5 text-sm font-semibold text-zinc-100 first:mt-0',
  'mt-3 mb-1 text-[13px] font-semibold text-zinc-200 first:mt-0',
  'mt-3 mb-1 text-[13px] font-medium text-zinc-300 first:mt-0',
  'mt-3 mb-1 text-[12px] font-medium tracking-wide text-zinc-400 uppercase first:mt-0',
];

function renderBlocks(blocks: Block[], key: string, cites: Cites, onCite?: () => void, tight = false): ReactNode[] {
  const inline = (text: string, k: string) => renderInline(text, k, cites, onCite);
  return blocks.map((b, n) => {
    const k = `${key}-${n}`;
    switch (b.type) {
      case 'p':
        return tight && n === 0 ? (
          <Fragment key={k}>{inline(b.text, k)}</Fragment>
        ) : (
          <p key={k} className={clsx('leading-relaxed', tight ? 'mt-1' : 'my-2 first:mt-0 last:mb-0')}>
            {inline(b.text, k)}
          </p>
        );
      case 'h': {
        const Tag = `h${b.level}` as 'h1';
        return (
          <Tag key={k} className={HEADING_CLASS[b.level]}>
            {inline(b.text, k)}
          </Tag>
        );
      }
      case 'code':
        return (
          <pre
            key={k}
            className="my-2.5 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-2.5 font-mono text-[12px] leading-relaxed text-zinc-300 first:mt-0 last:mb-0"
          >
            <code>{b.text}</code>
          </pre>
        );
      case 'hr':
        return <hr key={k} className="my-4 border-zinc-800" />;
      case 'quote':
        return (
          <blockquote key={k} className="my-2.5 border-l-2 border-zinc-700 pl-3 text-zinc-400 first:mt-0 last:mb-0">
            {renderBlocks(b.blocks, k, cites, onCite)}
          </blockquote>
        );
      case 'table':
        return (
          <div key={k} className="my-2.5 overflow-x-auto rounded-lg border border-zinc-800 first:mt-0 last:mb-0">
            <table className="w-full text-left text-[12.5px]">
              {b.header.some((h) => h.trim()) && (
                <thead className="bg-zinc-900/80 text-zinc-300">
                  <tr>
                    {b.header.map((h, c) => (
                      <th key={c} className="border-b border-zinc-800 px-3 py-1.5 font-semibold" style={{ textAlign: b.align[c] ?? undefined }}>
                        {inline(h, `${k}-h${c}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody className="divide-y divide-zinc-800/70">
                {b.rows.map((row, r) => (
                  <tr key={r}>
                    {b.header.map((_, c) => (
                      <td key={c} className="px-3 py-1.5 align-top text-zinc-300" style={{ textAlign: b.align[c] ?? undefined }}>
                        {inline(row[c] ?? '', `${k}-${r}-${c}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'list': {
        const isTasks = b.items.some((it) => it.checked !== null);
        const items = b.items.map((it, n2) => (
          <li key={n2} className={clsx(it.checked !== null && 'flex list-none items-start gap-2')}>
            {it.checked !== null && (
              <span
                aria-label={it.checked ? 'Done' : 'Not done'}
                className={clsx(
                  'mt-[3px] inline-flex size-3.5 shrink-0 items-center justify-center rounded-[4px] ring-1',
                  it.checked ? 'bg-accent-500 text-white ring-accent-500' : 'bg-zinc-900 ring-zinc-600',
                )}
              >
                {it.checked && <Check className="size-2.5" strokeWidth={3} />}
              </span>
            )}
            <div className="min-w-0">{renderBlocks(it.blocks, `${k}-${n2}`, cites, onCite, true)}</div>
          </li>
        ));
        return b.ordered ? (
          <ol key={k} start={b.start} className="my-2 list-decimal space-y-1 pl-5 marker:text-zinc-500 first:mt-0 last:mb-0">
            {items}
          </ol>
        ) : (
          <ul key={k} className={clsx('my-2 space-y-1 first:mt-0 last:mb-0', isTasks ? 'pl-0.5' : 'list-disc pl-5 marker:text-zinc-600')}>
            {items}
          </ul>
        );
      }
    }
  });
}

/** Markdown with clickable [n] citations. `onCite` runs when a citation is followed (e.g. to close a panel). */
export function AnswerMarkdown({
  source,
  citations = [],
  className,
  onCite,
}: {
  source: string;
  citations?: AiCitation[];
  className?: string;
  onCite?: () => void;
}) {
  const cites: Cites = new Map(citations.map((c) => [c.ref, c]));
  return <div className={clsx('min-w-0 text-[13px] break-words text-zinc-300', className)}>{renderBlocks(parseMarkdown(source), 'a', cites, onCite)}</div>;
}
