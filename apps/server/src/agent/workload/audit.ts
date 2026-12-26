// Programs that start, as the kernel's audit log tells them. Unlike a look at /proc, it misses none.
export interface AuditedProgram {
  pid: number;
  parent: number;
  file: string;
  args: string[];
  uid: number;
  login?: number;
  at: number;
  terminal: boolean;
  folder?: string;
}

const UNSET = 4294967295;
const HEAD = /^(?:node=\S+ )?type=(\w+) msg=audit\((\d+\.\d+):(\d+)\):\s?(.*)$/;

/** Values with spaces or quotes are written in hexadecimal digits. */
const text = (value = '') => (value.startsWith('"') ? value.slice(1, -1) : value === '(null)' ? '' : /^(?:[0-9A-F]{2})+$/.test(value) ? Buffer.from(value, 'hex').toString() : value);

function fields(line: string): Map<string, string> {
  // Names for people follow after this character. The numbers before it are enough.
  const [plain = ''] = line.split('\x1d');
  return new Map([...plain.matchAll(/([\w[\]]+)=("[^"]*"|\S*)/g)].map(([, name = '', value = '']) => [name, value]));
}

/** A long argument comes in pieces, over several records. */
function argument(all: Map<string, string>, i: number): string | undefined {
  const whole = all.get(`a${i}`);
  if (whole !== undefined) return text(whole);
  let pieces = '';
  for (let n = 0; all.has(`a${i}[${n}]`); n++) pieces += text(all.get(`a${i}[${n}]`));
  return pieces || undefined;
}

interface Pending {
  at: number;
  seen: number;
  call?: Map<string, string>;
  args: Map<string, string>;
  folder?: string;
}

const COMPLETE_AFTER_MS = 3000;

export class AuditReader {
  private readonly pending = new Map<string, Pending>();

  /** The programs whose records are complete. The records of one call share a number. */
  read(lines: string[], now = Date.now()): AuditedProgram[] {
    const done: AuditedProgram[] = [];
    const finish = (id: string) => {
      const p = this.pending.get(id);
      this.pending.delete(id);
      const program = p && programOf(p);
      if (program) done.push(program);
    };
    for (const line of lines) {
      const [, type, at, id = '', rest = ''] = HEAD.exec(line) ?? [];
      if (!type) continue;
      if (type === 'EOE' || type === 'PROCTITLE') {
        finish(id);
        continue;
      }
      if (type !== 'SYSCALL' && type !== 'EXECVE' && type !== 'CWD') continue;
      const p: Pending = this.pending.get(id) ?? { at: Math.round(Number(at) * 1000), seen: now, args: new Map() };
      this.pending.set(id, p);
      const all = fields(rest);
      if (type === 'SYSCALL') p.call = all;
      else if (type === 'CWD') p.folder = text(all.get('cwd'));
      else for (const [name, value] of all) p.args.set(name, value);
    }
    for (const [id, p] of this.pending) if (now - p.seen > COMPLETE_AFTER_MS) finish(id);
    return done;
  }
}

function programOf({ at, call, args, folder }: Pending): AuditedProgram | undefined {
  if (!call || !args.has('argc') || call.get('success') === 'no') return undefined;
  const list: string[] = [];
  for (let i = 0, arg = argument(args, 0); arg !== undefined; arg = argument(args, ++i)) list.push(arg);
  const login = Number(call.get('auid') ?? UNSET);
  return {
    pid: Number(call.get('pid')),
    parent: Number(call.get('ppid')),
    file: text(call.get('exe')),
    args: list,
    uid: Number(call.get('euid') ?? 0),
    login: login === UNSET ? undefined : login,
    at,
    terminal: !['(none)', '?', undefined].includes(call.get('tty')),
    folder,
  };
}
