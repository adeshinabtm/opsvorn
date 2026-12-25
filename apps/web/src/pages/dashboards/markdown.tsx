// A small, safe Markdown renderer for note widgets: headings, paragraphs, bold, italic, inline code,
// fenced code blocks, lists, quotes, rules and links. Output is React elements only (no HTML
// injection), and links are limited to http(s) and same-site relative URLs.
import { clsx } from 'clsx';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: string[] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'rule' };

const FENCE = /^\s{0,3}(```|~~~)\s*([\w+-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;

const startsBlock = (line: string) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || BULLET.test(line) || NUMBERED.test(line);

function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence[1]}\\s*$`).test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push({ kind: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: 'rule' });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(QUOTE.exec(lines[i++]!)![1]!);
      blocks.push({ kind: 'quote', blocks: parseBlocks(inner) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = !bullet;
      const re = ordered ? NUMBERED : BULLET;
      const items: string[] = [];
      while (i < lines.length) {
        const m = re.exec(lines[i]!);
        if (m) {
          items.push(ordered ? m[2]! : m[1]!);
          i++;
        } else if (items.length && lines[i]!.trim() && /^\s+/.test(lines[i]!) && !startsBlock(lines[i]!)) {
          items[items.length - 1] += `\n${lines[i++]!.trim()}`;
        } else break;
      }
      blocks.push({ kind: 'list', ordered, start: numbered ? Number(numbered[1]) : 1, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && (para.length === 0 || !startsBlock(lines[i]!))) para.push(lines[i++]!.trim());
    blocks.push({ kind: 'paragraph', lines: para });
  }
  return blocks;
}

/** Whether a link target is allowed: http(s) URLs and same-site relative paths. */
export function safeHref(raw: string): { href: string; external: boolean } | null {
  const href = raw.trim();
  if (/^https?:\/\/[^\s]+$/i.test(href)) return { href, external: true };
  if (/^(\/(?!\/)|#|\?|\.{1,2}\/)[^\s]*$/.test(href)) return { href, external: false };
  return null;
}

const INLINE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(?=\S)([\s\S]+?)\*\*|__(?=\S)([\s\S]+?)__|\*(?=[^\s*])([\s\S]+?)\*|(?<![A-Za-z0-9_])_(?=[^\s_])([\s\S]+?)_(?![A-Za-z0-9_])|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"\]])/g;

const linkClass = 'text-accent-300 underline decoration-accent-500/40 underline-offset-2 transition-colors hover:text-accent-200 hover:decoration-accent-300';

function MdLink({ href, children }: { href: string; children: ReactNode }) {
  const safe = safeHref(href);
  if (!safe) return <>{children}</>;
  if (safe.external)
    return (
      <a href={safe.href} target="_blank" rel="noopener noreferrer" className={linkClass}>
        {children}
      </a>
    );
  if (safe.href.startsWith('/'))
    return (
      <Link to={safe.href} className={linkClass}>
        {children}
      </Link>
    );
  return (
    <a href={safe.href} className={linkClass}>
      {children}
    </a>
  );
}

function inline(text: string, key = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}.${n++}`;
    if (m[1] !== undefined)
      out.push(
        <code key={k} className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[0.85em] text-zinc-200">
          {m[1]}
        </code>,
      );
    else if (m[2] !== undefined)
      out.push(
        <MdLink key={k} href={m[3]!}>
          {inline(m[2], k)}
        </MdLink>,
      );
    else if (m[4] !== undefined || m[5] !== undefined)
      out.push(
        <strong key={k} className="font-semibold text-zinc-100">
          {inline((m[4] ?? m[5])!, k)}
        </strong>,
      );
    else if (m[6] !== undefined || m[7] !== undefined) out.push(<em key={k}>{inline((m[6] ?? m[7])!, k)}</em>);
    else if (m[8] !== undefined)
      out.push(
        <MdLink key={k} href={m[8]}>
          {m[8]}
        </MdLink>,
      );
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Inline Markdown with line breaks kept (as in chat and comments). */
function lines(text: string, key: string): ReactNode[] {
  return text.split('\n').flatMap((l, i) => (i === 0 ? inline(l, `${key}.${i}`) : [<br key={`${key}.br${i}`} />, ...inline(l, `${key}.${i}`)]));
}

const HEADING_CLASS = ['text-lg font-semibold text-zinc-50', 'text-base font-semibold text-zinc-50', 'text-sm font-semibold text-zinc-100'];

function renderBlocks(blocks: Block[], key: string): ReactNode[] {
  return blocks.map((b, i) => {
    const k = `${key}.${i}`;
    switch (b.kind) {
      case 'heading': {
        const Tag = (['h2', 'h3', 'h4', 'h5', 'h6', 'h6'] as const)[b.level - 1]!;
        return (
          <Tag key={k} className={clsx(HEADING_CLASS[Math.min(b.level, 3) - 1], 'leading-snug tracking-tight')}>
            {inline(b.text, k)}
          </Tag>
        );
      }
      case 'paragraph':
        return <p key={k}>{lines(b.lines.join('\n'), k)}</p>;
      case 'code':
        return (
          <pre key={k} className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950/70 px-2.5 py-2 font-mono text-xs leading-relaxed text-zinc-200" data-lang={b.lang || undefined}>
            <code>{b.text}</code>
          </pre>
        );
      case 'list': {
        const items = b.items.map((item, j) => <li key={`${k}.${j}`}>{lines(item, `${k}.${j}`)}</li>);
        return b.ordered ? (
          <ol key={k} start={b.start} className="list-decimal space-y-0.5 pl-5 marker:text-zinc-500">
            {items}
          </ol>
        ) : (
          <ul key={k} className="list-disc space-y-0.5 pl-5 marker:text-zinc-500">
            {items}
          </ul>
        );
      }
      case 'quote':
        return (
          <blockquote key={k} className="space-y-2 border-l-2 border-zinc-700 pl-3 text-zinc-400">
            {renderBlocks(b.blocks, k)}
          </blockquote>
        );
      case 'rule':
        return <hr key={k} className="border-zinc-800" />;
    }
  });
}

/** One line of a text: links show their words only. */
export const withoutLinks = (text: string) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'));
  return <div className={clsx('space-y-2 text-[13px] leading-relaxed text-zinc-300', className)}>{renderBlocks(blocks, 'md')}</div>;
}
