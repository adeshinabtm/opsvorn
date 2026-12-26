// Programs that start on this machine, read from /proc. The kernel numbers processes in order, so one short
// file tells whether there are new ones, and only those are read.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

export interface Program {
  pid: number;
  parent: number;
  name: string;
  /** Empty when the agent isn't allowed to see it. */
  file: string;
  args: string[];
  uid: number;
  /** The user who signed in. It stays the same through sudo. */
  login?: number;
  /** When it started, in milliseconds. */
  at: number;
  terminal: boolean;
  /** Its file was deleted, or never was on a disk. */
  deleted: boolean;
  container?: string;
  /** The other end, if its input is a network connection. */
  remote?: { ip: string; port: number };
}

export interface Listener {
  ip: string;
  port: number;
  program?: Program;
}

const text = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};
const link = (path: string): string | undefined => {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
};

/** An address as /proc/net/tcp writes it: words of four bytes in the byte order of the processor. */
export function socketAddress(hex: string): { ip: string; port: number } {
  const [address = '', port = '0'] = hex.split(':');
  const bytes = (address.match(/.{8}/g) ?? []).flatMap((word) => (word.match(/../g) ?? []).reverse().map((b) => parseInt(b, 16)));
  const mapped = bytes.length === 16 && bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255;
  const v4 = bytes.length === 4 ? bytes : mapped ? bytes.slice(12) : undefined;
  const words = Array.from({ length: 8 }, (_, i) => (((bytes[i * 2] ?? 0) << 8) | (bytes[i * 2 + 1] ?? 0)).toString(16)).join(':');
  return { ip: v4 ? v4.join('.') : words.replace(/(^|:)0(:0)+(:|$)/, '::'), port: parseInt(port, 16) };
}

const sockets = (table: string | undefined) =>
  (table ?? '')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length > 9)
    .map((f) => ({ local: f[1]!, remote: f[2]!, state: f[3], inode: f[9]! }));

/** One file with many names: the name it was started by says what it does. */
const MANY_IN_ONE = /\/(busybox|toybox|coreutils)$/;
const NEW_FOR_MS = 1500;
/** More new numbers than this at once are looked up in the list of all processes. */
const MOST_NUMBERS = 1000;
const EVERY_PROGRAM_MS = 30_000;

export class Processes {
  readonly known = new Map<number, Program>();
  /** Numbers of programs or threads that had ended before they could be read. */
  gone = 0;
  private readonly young = new Map<number, number>();
  private last = -1;
  private everyAt = 0;
  private boot = 0;

  constructor(private readonly root = '') {}

  /** The programs that started since the last call. The first call only takes stock. */
  round(now = Date.now()): Program[] {
    const first = this.last < 0;
    const last = Number(text(`${this.root}/proc/loadavg`)?.trim().split(' ').at(-1) ?? 0);
    const every = first || now - this.everyAt >= EVERY_PROGRAM_MS;
    const numbers = new Set(this.young.keys());
    const more = last - this.last;
    const inOrder = !first && more >= 0 && more <= MOST_NUMBERS;
    if (inOrder) for (let pid = this.last + 1; pid <= last; pid++) numbers.add(pid);
    if (every || !inOrder) {
      const all = this.all();
      for (const pid of this.known.keys()) if (!all.has(pid)) this.known.delete(pid);
      for (const pid of all) numbers.add(pid);
      this.everyAt = now;
    }
    this.last = last;

    const started: Program[] = [];
    for (const pid of numbers) {
      const before = this.known.get(pid);
      const program = this.read(pid);
      if (!program || program === 'gone') {
        if (program && !this.young.has(pid)) this.gone++;
        this.young.delete(pid);
        continue;
      }
      const same = before && before.at === program.at;
      if (!same && !first) this.young.set(pid, now + NEW_FOR_MS);
      else if ((this.young.get(pid) ?? 0) < now) this.young.delete(pid);
      if (same && before.file === program.file && before.args.join('\0') === program.args.join('\0')) continue;
      this.known.set(pid, program);
      // A process that changes its title, as many servers do, doesn't start a program.
      if (first || this.isCopy(program) || (same && before.file === program.file && isTitle(program))) continue;
      started.push(program);
    }
    return started;
  }

  /** The names of the programs that led to this one, the nearest first. */
  ancestors(program: Program): Program[] {
    const found: Program[] = [];
    for (let p = this.known.get(program.parent); p && found.length < 8 && !found.includes(p); p = this.known.get(p.parent)) found.push(p);
    return found;
  }

  /** Sockets of this machine that wait for connections. */
  listeners(): Omit<Listener, 'program'>[] {
    return ['tcp', 'tcp6'].flatMap((kind) => this.listening(kind).map((s) => socketAddress(s.local)));
  }

  /** The program that waits for connections at a port. */
  owner(port: number): Program | undefined {
    const inodes = new Set(['tcp', 'tcp6'].flatMap((kind) => this.listening(kind)).filter((s) => socketAddress(s.local).port === port).map((s) => `socket:[${s.inode}]`));
    for (const program of this.known.values()) {
      const dir = `${this.root}/proc/${program.pid}/fd`;
      let files: string[] = [];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      if (files.some((fd) => inodes.has(link(`${dir}/${fd}`) ?? ''))) return program;
    }
    return undefined;
  }

  private listening(kind: string) {
    return sockets(text(`${this.root}/proc/1/net/${kind}`) ?? text(`${this.root}/proc/net/${kind}`)).filter((s) => s.state === '0A');
  }

  private all(): Set<number> {
    return new Set(readdirSync(`${this.root}/proc`).filter((name) => /^\d+$/.test(name)).map(Number));
  }

  /** Between fork and exec, and in servers with several processes, a process runs its parent's program. */
  private isCopy(program: Program): boolean {
    const parent = this.known.get(program.parent);
    return !!parent && parent.file === program.file && (isTitle(program) || parent.args.join('\0') === program.args.join('\0'));
  }

  /** Undefined for a thread, or one of the kernel's own. */
  private read(pid: number): Program | 'gone' | undefined {
    const dir = `${this.root}/proc/${pid}`;
    const status = text(`${dir}/status`);
    const stat = text(`${dir}/stat`);
    if (!status || !stat) return 'gone';
    const of = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1];
    // Threads have numbers of their own.
    if (Number(of('Tgid')) !== pid) return undefined;
    const args = (text(`${dir}/cmdline`) ?? '').replace(/\0+$/, '').split('\0');
    const exe = link(`${dir}/exe`) ?? '';
    if (!exe && !args[0]) return undefined;
    const deleted = exe.endsWith(' (deleted)');
    const file = deleted ? exe.slice(0, -' (deleted)'.length) : exe;
    const title = of('Name') ?? '';
    // Its name is in parentheses and may contain anything, so the fields are counted from the last one.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const login = Number(text(`${dir}/loginuid`) ?? 4294967295);
    this.boot ||= Number(/^btime (\d+)/m.exec(text(`${this.root}/proc/stat`) ?? '')?.[1] ?? 0) * 1000;
    return {
      pid,
      parent: Number(fields[1]),
      name: file && !MANY_IN_ONE.test(file) ? basename(file) : title,
      file,
      args,
      uid: Number(of('Uid')?.split(/\s+/)[1] ?? 0),
      login: login === 4294967295 ? undefined : login,
      at: this.boot + Number(fields[19]) * 10,
      terminal: Number(fields[4]) !== 0,
      deleted: deleted || file.startsWith('/memfd:'),
      container: /(?:^|[/:-])([0-9a-f]{64})(?:\.scope)?(?:\/|$)/m.exec(text(`${dir}/cgroup`) ?? '')?.[1],
      remote: this.remote(dir),
    };
  }

  private remote(dir: string): Program['remote'] {
    const inode = /^socket:\[(\d+)\]$/.exec(link(`${dir}/fd/0`) ?? '')?.[1];
    if (!inode) return undefined;
    const socket = ['tcp', 'tcp6'].flatMap((kind) => sockets(text(`${dir}/net/${kind}`))).find((s) => s.inode === inode);
    return socket && socketAddress(socket.remote);
  }
}

/** A title such as “postgres: writer” or “nginx: worker process” instead of arguments. */
const isTitle = (program: Program) => program.args.length === 1 && /[: ]/.test(program.args[0]!);
