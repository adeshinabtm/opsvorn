// A small, safe Markdown renderer for incident notes and postmortems. It builds React elements directly
// (never HTML strings), so user content can't inject markup. Supported: headings, paragraphs (single
// newlines are kept as line breaks), bullet/numbered/task lists with nesting, block quotes, fenced code,
// tables, horizontal rules, and inline code, bold, italic, strikethrough, links and bare URLs.

import clsx from 'clsx';
import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Check } from 'lucide-react';

type Align = 'left' | 'center' | 'right' | null;
type ListItem = { checked: boolean | null; blocks: Block[] };
type Block =
  | { type: 'p'; text: string }
  | { type: 'h'; level: number; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'hr' }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { type: 'table'; header: string[]; align: Align[]; rows: string[][] };

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const indentOf = (line: string) => line.length - line.trimStart().length;

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: string[], i: number) {
  return lines[i]!.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!) && lines[i + 1]!.includes('-');
}

function isBlockStart(lines: string[], i: number) {
  const l = lines[i]!;
  return FENCE_RE.test(l) || HEADING_RE.test(l) || HR_RE.test(l) || QUOTE_RE.test(l) || LIST_RE.test(l) || isTableStart(lines, i);
}

function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(marker)) body.push(lines[i++]!);
      i++; // closing fence (or end of input)
      blocks.push({ type: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: 'h', level: heading[1]!.length, text: heading[2]! });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && QUOTE_RE.test(lines[i]!)) body.push(QUOTE_RE.exec(lines[i++]!)![1]!);
      blocks.push({ type: 'quote', blocks: parseBlocks(body) });
      continue;
    }

    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const align: Align[] = splitRow(lines[i + 1]!).map((c) =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null,
      );
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) rows.push(splitRow(lines[i++]!));
      blocks.push({ type: 'table', header, align, rows });
      continue;
    }

    const li = LIST_RE.exec(line);
    if (li) {
      const base = li[1]!.length;
      const ordered = /\d/.test(li[2]!);
      const start = ordered ? Number.parseInt(li[2]!, 10) : 1;
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = LIST_RE.exec(lines[i]!);
        if (!m || m[1]!.length !== base || /\d/.test(m[2]!) !== ordered) break;
        let text = m[3]!;
        let checked: boolean | null = null;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
        if (task) {
          checked = task[1] !== ' ';
          text = task[2]!;
        }
        const contentIndent = base + m[2]!.length + 1;
        const body = [text];
        i++;
        while (i < lines.length) {
          const next = lines[i]!;
          if (!next.trim()) {
            let j = i + 1;
            while (j < lines.length && !lines[j]!.trim()) j++;
            if (j < lines.length && indentOf(lines[j]!) > base) {
              body.push('');
              i++;
              continue;
            }
            break;
          }
          const ind = indentOf(next);
          if (ind > base) {
            body.push(next.slice(Math.min(ind, contentIndent)));
            i++;
            continue;
          }
          if (isBlockStart(lines, i)) break;
          body.push(next.trim()); // lazy continuation of the item's paragraph
          i++;
        }
        items.push({ checked, blocks: parseBlocks(body) });
        // A blank line between items of the same list doesn't end the list.
        let j = i;
        while (j < lines.length && !lines[j]!.trim()) j++;
        const again = j < lines.length ? LIST_RE.exec(lines[j]!) : null;
        if (again && again[1]!.length === base && /\d/.test(again[2]!) === ordered) i = j;
      }
      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i]!.trim() && !isBlockStart(lines, i)) para.push(lines[i++]!.trim());
    blocks.push({ type: 'p', text: para.join('\n') });
  }
  return blocks;
}

/** Only web, mail and in-app links are clickable; anything else (javascript:, data:, …) renders as text. */
export function safeHref(url: string): string | null {
  const u = url.trim();
  if (/^(https?:\/\/|mailto:)/i.test(u)) return u;
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  if (u.startsWith('#')) return u;
  return null;
}

function MdLink({ href, children }: { href: string; children: ReactNode }) {
  const cls = 'text-accent-300 underline decoration-accent-500/40 underline-offset-2 hover:text-accent-200 hover:decoration-accent-300';
  if (href.startsWith('/') || href.startsWith('#'))
    return (
      <Link to={href} className={cls}>
        {children}
      </Link>
    );
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={cls}>
      {children}
    </a>
  );
}

const INLINE_RULES: Array<{ re: RegExp; render: (m: RegExpExecArray, key: string) => ReactNode }> = [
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
    render: (m, key) => {
      const href = safeHref(m[2]!);
      return href ? (
        <MdLink key={key} href={href}>
          {renderInline(m[1]!, key)}
        </MdLink>
      ) : (
        <Fragment key={key}>{renderInline(m[1]!, key)}</Fragment>
      );
    },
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
    render: (m, key) => (
      <strong key={key} className="font-semibold text-zinc-100">
        {renderInline(m[2]!, key)}
      </strong>
    ),
  },
  {
    re: /^~~(?=\S)([\s\S]*?\S)~~/,
    render: (m, key) => (
      <del key={key} className="text-zinc-500">
        {renderInline(m[1]!, key)}
      </del>
    ),
  },
  {
    re: /^(\*|_)(?=\S)([\s\S]*?\S)\1(?![\w*])/,
    render: (m, key) => <em key={key}>{renderInline(m[2]!, key)}</em>,
  },
];

function renderInline(text: string, keyPrefix = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = '';
  const flush = () => {
    if (!buf) return;
    const parts = buf.split('\n');
    parts.forEach((part, n) => {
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
    // Emphasis with "_" only starts at a word boundary (snake_case stays as is); URLs only at word starts.
    const prev = i > 0 ? text[i - 1]! : ' ';
    let matched = false;
    if ('`[*_~h'.includes(ch) && !(ch === '_' && /\w/.test(prev)) && !(ch === 'h' && /\w/.test(prev))) {
      const rest = text.slice(i);
      for (const rule of INLINE_RULES) {
        const m = rule.re.exec(rest);
        if (!m) continue;
        flush();
        out.push(rule.render(m, `${keyPrefix}-${out.length}`));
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
  'mt-6 mb-2 text-lg font-semibold text-zinc-50 first:mt-0',
  'mt-6 mb-2 border-b border-zinc-800 pb-1.5 text-[15px] font-semibold text-zinc-50 first:mt-0',
  'mt-5 mb-1.5 text-sm font-semibold text-zinc-100 first:mt-0',
  'mt-4 mb-1 text-[13px] font-semibold text-zinc-200 first:mt-0',
  'mt-4 mb-1 text-[13px] font-medium text-zinc-300 first:mt-0',
  'mt-4 mb-1 text-[12px] font-medium tracking-wide text-zinc-400 uppercase first:mt-0',
];

function renderBlocks(blocks: Block[], key: string, tight = false): ReactNode[] {
  return blocks.map((b, n) => {
    const k = `${key}-${n}`;
    switch (b.type) {
      case 'p':
        return tight && n === 0 ? (
          <Fragment key={k}>{renderInline(b.text, k)}</Fragment>
        ) : (
          <p key={k} className={clsx('leading-relaxed', tight ? 'mt-1' : 'my-2 first:mt-0 last:mb-0')}>
            {renderInline(b.text, k)}
          </p>
        );
      case 'h': {
        const Tag = `h${b.level}` as 'h1';
        return (
          <Tag key={k} className={HEADING_CLASS[b.level]}>
            {renderInline(b.text, k)}
          </Tag>
        );
      }
      case 'code':
        return (
          <pre
            key={k}
            className="my-3 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-2.5 font-mono text-[12px] leading-relaxed text-zinc-300 first:mt-0 last:mb-0"
          >
            <code>{b.text}</code>
          </pre>
        );
      case 'hr':
        return <hr key={k} className="my-5 border-zinc-800" />;
      case 'quote':
        return (
          <blockquote key={k} className="my-3 border-l-2 border-zinc-700 pl-3 text-zinc-400 first:mt-0 last:mb-0">
            {renderBlocks(b.blocks, k)}
          </blockquote>
        );
      case 'table':
        return (
          <div key={k} className="my-3 overflow-x-auto rounded-lg border border-zinc-800 first:mt-0 last:mb-0">
            <table className="w-full text-left text-[12.5px]">
              {b.header.some((h) => h.trim()) && (
                <thead className="bg-zinc-900/80 text-zinc-300">
                  <tr>
                    {b.header.map((h, c) => (
                      <th key={c} className="border-b border-zinc-800 px-3 py-1.5 font-semibold" style={{ textAlign: b.align[c] ?? undefined }}>
                        {renderInline(h, `${k}-h${c}`)}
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
                        {renderInline(row[c] ?? '', `${k}-${r}-${c}`)}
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
            <div className={clsx('min-w-0', it.checked && 'text-zinc-500 line-through decoration-zinc-600')}>{renderBlocks(it.blocks, `${k}-${n2}`, true)}</div>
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

export function parseMarkdown(src: string) {
  return parseBlocks(src.replace(/\r\n?/g, '\n').split('\n'));
}

export function Markdown({ source, className }: { source: string; className?: string }) {
  return <div className={clsx('min-w-0 text-[13px] break-words text-zinc-300', className)}>{renderBlocks(parseMarkdown(source), 'md')}</div>;
}

/** Textarea with Write / Preview tabs. Cmd/Ctrl+Enter calls `onSubmit`. */
export function MarkdownEditor({
  value,
  onChange,
  placeholder,
  rows = 4,
  onSubmit,
  autoFocus,
  className,
  minHeight,
  footer,
  mono,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
  onSubmit?: () => void;
  autoFocus?: boolean;
  className?: string;
  minHeight?: number;
  footer?: ReactNode;
  mono?: boolean;
}) {
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const ref = useRef<HTMLTextAreaElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && onSubmit) {
      e.preventDefault();
      onSubmit();
    }
  };
  return (
    <div className={clsx('overflow-hidden rounded-lg border border-zinc-700/80 bg-zinc-900/60 focus-within:border-accent-500/60', className)}>
      <div className="flex items-center gap-1 border-b border-zinc-800 bg-zinc-900/80 px-1.5 py-1">
        {(['write', 'preview'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => {
              setTab(t);
              if (t === 'write') setTimeout(() => ref.current?.focus(), 0);
            }}
            className={clsx(
              'cursor-pointer rounded-md px-2 py-0.5 text-[12px] font-medium transition-colors',
              tab === t ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300',
            )}
          >
            {t === 'write' ? 'Write' : 'Preview'}
          </button>
        ))}
        <span className="ml-auto pr-1 text-[11px] text-zinc-600">Markdown supported</span>
      </div>
      {tab === 'write' ? (
        <textarea
          ref={ref}
          value={value}
          rows={rows}
          autoFocus={autoFocus}
          data-autofocus={autoFocus ? true : undefined}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          style={minHeight ? { minHeight } : undefined}
          className={clsx(
            'block w-full resize-y bg-transparent px-3 py-2 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:outline-none',
            mono && 'font-mono text-[12.5px] leading-relaxed',
          )}
        />
      ) : (
        <div className="overflow-y-auto px-3 py-2.5" style={{ minHeight: minHeight ?? rows * 20 + 16 }}>
          {value.trim() ? <Markdown source={value} /> : <p className="text-[13px] text-zinc-600">Nothing to preview</p>}
        </div>
      )}
      {footer && <div className="flex items-center gap-2 border-t border-zinc-800 bg-zinc-900/80 px-2 py-1.5">{footer}</div>}
    </div>
  );
}
