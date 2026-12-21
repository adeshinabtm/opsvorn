// A unified-diff (git format) parser and a side-scrolling diff view for patches.
import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, FileCode2, FileMinus2, FilePlus2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { DiffStat } from './parts';

export type DiffRowKind = 'add' | 'del' | 'ctx' | 'hunk' | 'meta';

export interface DiffRow {
  kind: DiffRowKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export interface DiffFile {
  path: string;
  status: 'modified' | 'added' | 'deleted';
  additions: number;
  deletions: number;
  rows: DiffRow[];
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/** Splits a git unified diff into files, with old and new line numbers on every row. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const lines = diff.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      file = { path: m?.[2] ?? line.slice(11), status: 'modified', additions: 0, deletions: 0, rows: [] };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    if (!inHunk) {
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('--- /dev/null')) file.status = 'added';
      else if (line.startsWith('+++ /dev/null')) file.status = 'deleted';
      else if (line.startsWith('+++ b/')) file.path = line.slice(6);
    }
    const h = HUNK.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      inHunk = true;
      file.rows.push({ kind: 'hunk', text: line, oldNo: null, newNo: null });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\')) file.rows.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
    else if (line.startsWith('+')) {
      file.rows.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
      file.additions++;
    } else if (line.startsWith('-')) {
      file.rows.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
      file.deletions++;
    } else file.rows.push({ kind: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
  }
  return files;
}

const ROW_CLS: Record<DiffRowKind, string> = {
  add: 'bg-emerald-500/10 text-emerald-100',
  del: 'bg-rose-500/10 text-rose-100',
  ctx: 'text-zinc-300',
  hunk: 'bg-sky-500/[0.06] text-sky-300/80',
  meta: 'text-zinc-500 italic',
};

const SIGN: Record<DiffRowKind, string> = { add: '+', del: '-', ctx: ' ', hunk: '', meta: '' };

function FileIcon({ status }: { status: DiffFile['status'] }) {
  if (status === 'added') return <FilePlus2 className="size-3.5 shrink-0 text-emerald-400" />;
  if (status === 'deleted') return <FileMinus2 className="size-3.5 shrink-0 text-rose-400" />;
  return <FileCode2 className="size-3.5 shrink-0 text-zinc-400" />;
}

function DiffFileView({ file }: { file: DiffFile }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/60">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center gap-2 border-b border-zinc-800 bg-zinc-900/70 px-3 py-2 text-left hover:bg-zinc-900"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />}
        <FileIcon status={file.status} />
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{file.path}</span>
        {file.status !== 'modified' && <span className="text-[11px] text-zinc-500">{file.status === 'added' ? 'new file' : 'deleted'}</span>}
        <DiffStat additions={file.additions} deletions={file.deletions} />
      </button>
      {open && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse font-mono text-[12px] leading-5">
            <tbody>
              {file.rows.map((r, i) => (
                <tr key={i} className={ROW_CLS[r.kind]}>
                  {r.kind === 'hunk' || r.kind === 'meta' ? (
                    <td colSpan={3} className="px-3 py-0.5 whitespace-pre">
                      {r.text}
                    </td>
                  ) : (
                    <>
                      <td className="w-10 border-r border-zinc-800/70 px-2 text-right text-zinc-600 select-none">{r.oldNo ?? ''}</td>
                      <td className="w-10 border-r border-zinc-800/70 px-2 text-right text-zinc-600 select-none">{r.newNo ?? ''}</td>
                      <td className="px-3 whitespace-pre">
                        <span className="mr-2 inline-block w-2 text-zinc-500 select-none">{SIGN[r.kind]}</span>
                        {r.text}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function DiffView({ diff, className }: { diff: string; className?: string }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  if (!files.length) return <pre className={clsx('overflow-x-auto rounded-lg bg-zinc-950 p-3 font-mono text-xs text-zinc-300', className)}>{diff || 'Empty diff'}</pre>;
  return (
    <div className={clsx('space-y-3', className)}>
      {files.map((f, i) => (
        <DiffFileView key={`${f.path}-${i}`} file={f} />
      ))}
    </div>
  );
}
