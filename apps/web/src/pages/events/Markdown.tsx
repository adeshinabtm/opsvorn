import { Fragment, type ReactNode } from 'react';

/**
 * Small, safe Markdown renderer for event text (Datadog events may wrap Markdown in "%%%" lines):
 * paragraphs, headings, bullet and numbered lists, fenced code, block quotes, inline code, bold,
 * italics and http(s)/mailto links. Everything is rendered as React elements (never raw HTML).
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim() !== '%%%');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^\s*```/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push(
        <pre key={key++} className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950/70 px-3 py-2 font-mono text-[12px] leading-relaxed text-zinc-200">
          {body.join('\n')}
        </pre>,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      blocks.push(
        <div key={key++} className={level <= 2 ? 'text-[14px] font-semibold text-zinc-100' : 'text-[13px] font-semibold text-zinc-200'}>
          {inline(heading[2]!)}
        </div>,
      );
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
      const List = ordered ? 'ol' : 'ul';
      blocks.push(
        <List key={key++} className={ordered ? 'list-decimal pl-5' : 'list-disc pl-5'}>
          {items.map((it, j) => (
            <li key={j} className="py-0.5 marker:text-zinc-600">
              {inline(it)}
            </li>
          ))}
        </List>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) quote.push(lines[i++]!.replace(/^\s*>\s?/, ''));
      blocks.push(
        <blockquote key={key++} className="border-l-2 border-zinc-700 pl-3 text-zinc-400">
          {inline(quote.join(' '))}
        </blockquote>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^\s*(```|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(lines[i]!)) para.push(lines[i++]!);
    blocks.push(
      <p key={key++}>
        {para.map((p, j) => (
          <Fragment key={j}>
            {j > 0 && <br />}
            {inline(p)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className={className ?? 'flex flex-col gap-2 text-[13px] leading-relaxed break-words text-zinc-300'}>{blocks}</div>;
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[[^\]]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function safeHref(url: string): string | null {
  return /^(https?:|mailto:)/i.test(url) || url.startsWith('/') ? url : null;
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const [tok] = m;
    if (m[1]) {
      out.push(
        <code key={k++} className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[12px] text-zinc-100">
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (m[2]) {
      out.push(
        <strong key={k++} className="font-semibold text-zinc-100">
          {inline(tok.slice(2, -2))}
        </strong>,
      );
    } else if (m[3]) {
      out.push(<em key={k++}>{inline(tok.slice(1, -1))}</em>);
    } else if (m[4]) {
      const [, label, url] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok)!;
      const href = safeHref(url!);
      out.push(
        href ? (
          <a key={k++} href={href} target="_blank" rel="noreferrer noopener" className="text-accent-300 hover:underline">
            {label}
          </a>
        ) : (
          label
        ),
      );
    } else {
      out.push(
        <a key={k++} href={tok} target="_blank" rel="noreferrer noopener" className="break-all text-accent-300 hover:underline">
          {tok}
        </a>,
      );
    }
    last = at + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
