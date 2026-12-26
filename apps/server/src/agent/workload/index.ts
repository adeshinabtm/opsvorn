// Watches what runs on this machine: programs that start, files that decide who may do what, ports that open and
// kernel modules. Each becomes a log record from the source “workload”, which detection rules and searches read.
import { mkdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname } from 'node:path';
import { AuditReader, type AuditedProgram } from './audit';
import { WatchedFiles, type FileChange, type FileState } from './files';
import { Processes, type Program } from './processes';
import { commandLine } from './secrets';

export interface WorkloadEvent {
  at: number;
  /** What the workspace reads as a line of JSON. */
  line: string;
}

interface Kept {
  files: Record<string, FileState>;
  ports: Record<string, number>;
  modules: string[];
}

type Attributes = Record<string, unknown>;

const TEMPORARY = /^\/(?:var\/)?(?:tmp|dev\/shm|run\/shm|run\/user\/\d+|run\/lock)\//;
const INTERPRETER = /^(?:ba|da|a|z|k|c|tc|fi)?sh$|^(?:python|perl|ruby|php|node|lua)[\d.]*$/;
const INSTALLER = /^(?:dpkg|apt|apt-get|aptitude|unattended-upgr\w*|rpm|dnf5?|yum|microdnf|zypper|apk|pacman|snap|snapd)$/;
/** Ports from here on are given out by the system, so their number says nothing. */
const FIRST_DYNAMIC_PORT = 32768;

const REPEAT_AFTER_MS = 10 * 60_000;
const MOST_REPEATED = 5000;
const EVENTS_PER_SECOND = 20;
const MOST_AT_ONCE = 500;
const MOST_QUEUED = 5000;
const MOST_IN_ONE_REQUEST = 500;
const SAVE_PORTS_EVERY_MS = 3600_000;
const FORGET_PORT_MS = 24 * 3600_000;
const PROGRAMS_EVERY_MS = 60_000;
const REPORT_EVERY_MS = 5 * 60_000;

/** Names of users and groups. */
class Accounts {
  private read = 0;
  private users = new Map<number, string>();
  private groups = new Map<number, string>();

  constructor(private readonly root: string) {}

  user = (id?: number) => (id === undefined ? undefined : (this.refresh(), this.users.get(id) ?? String(id)));
  group = (id?: number) => (id === undefined ? undefined : (this.refresh(), this.groups.get(id) ?? String(id)));

  private refresh() {
    const table = (name: string) => {
      const rows = readFileSync(`${this.root}/etc/${name}`, 'utf8').split('\n').map((l) => l.split(':')).filter((f) => f.length > 2);
      return new Map(rows.reverse().map(([who = '', , id]) => [Number(id), who]));
    };
    try {
      const changed = statSync(`${this.root}/etc/passwd`).ctimeMs;
      if (changed === this.read) return;
      this.users = table('passwd');
      this.groups = table('group');
      this.read = changed;
    } catch {
      // Without the file, the numbers have to do.
    }
  }
}

export class Workload {
  private readonly root: string;
  private readonly processes: Processes;
  private readonly accounts: Accounts;
  private readonly audit = new AuditReader();
  private readonly kept: Partial<Kept>;
  private readonly watched: WatchedFiles;
  private readonly repeated = new Map<string, { until: number; count: number }>();
  private readonly sent = new Map<number, string>();
  private readonly installs: { from: number; until: number }[] = [];
  private queue: WorkloadEvent[] = [];
  private counts = { programs: 0, repeated: 0, skipped: 0 };
  private allowance = MOST_AT_ONCE;
  private allowanceAt = 0;
  private programFilesAt = 0;
  private reportedAt = 0;
  private audited = 0;
  private readFiles = false;
  private dirty = false;

  constructor(private readonly options: { stateFile: string; root?: string; files?: string[] }) {
    this.root = options.root ?? '';
    this.processes = new Processes(this.root);
    this.accounts = new Accounts(this.root);
    this.kept = this.load();
    this.watched = new WatchedFiles(this.root, options.files, this.kept.files);
  }

  /** Looks for programs that have started. */
  programs(now = Date.now()) {
    for (const program of this.processes.round(now)) this.started(program, now);
    const running = [...this.processes.known.values()].some(isInstaller);
    const last = this.installs.at(-1);
    if (running && last && now - last.until < 5000) last.until = now;
    else if (running) this.installs.splice(0, this.installs.length - 20, ...this.installs.slice(-20), { from: now, until: now });
  }

  /** Programs from the audit log, which also has those that ended at once. */
  auditLines(lines: string[], now = Date.now()) {
    for (const program of this.audit.read(lines, now)) {
      this.audited = now;
      this.started(program, now);
    }
  }

  /** Compares the watched files with how they were. */
  async files(now = Date.now()) {
    const programs = now - this.programFilesAt >= PROGRAMS_EVERY_MS;
    if (programs) this.programFilesAt = now;
    const changes = await this.watched.round(programs, now);
    this.readFiles = true;
    if (!changes.length && this.kept.files) return;
    this.dirty = true;
    const installed = changes.filter((c) => c.kind !== 'accounts' && c.kind !== 'login' && c.kind !== 'own' && this.isInstall(c.at));
    if (installed.length > 5) this.add(now, `A package manager changed ${installed.length} files`, {
      evt: { name: 'package_update', category: 'file' }, files: { count: installed.length, paths: installed.slice(0, 50).map((c) => c.path) },
    });
    for (const change of changes) if (installed.length <= 5 || !installed.includes(change)) this.fileChanged(change);
  }

  /** Looks for ports that have opened and modules the kernel has loaded. */
  ports(now = Date.now()) {
    const before = this.kept.ports;
    const ports: Record<string, number> = Object.fromEntries(Object.entries(before ?? {}).filter(([, at]) => now - at < FORGET_PORT_MS));
    for (const { ip, port } of this.processes.listeners()) {
      const place = `${ip}:${port}`;
      const isNew = !(place in ports);
      if (isNew || now - ports[place]! > SAVE_PORTS_EVERY_MS) this.dirty = true;
      if (before && isNew) {
        const program = this.processes.owner(port);
        const own = !!program && String(program.pid) === this.self();
        const name = `${program?.name ?? ''} ${port < FIRST_DYNAMIC_PORT ? port : 'dynamic'} ${isLocal(ip)}`;
        if (!own) this.once(`listen ${name}`, now, true, (count) => this.add(now, `${program?.name ?? 'A program'} waits for connections at ${place}`, {
          evt: { name: 'listen', category: 'network' },
          network: { local: { ip, port }, reach: isLocal(ip) ? 'this machine' : 'network' },
          ...(program && this.describe(program)),
          ...(count && { repeated: count }),
        }));
      }
      if (this.dirty) ports[place] = now;
    }
    this.kept.ports = ports;

    const lines = this.read('/proc/modules').split('\n').filter(Boolean);
    const modules = lines.map((l) => l.split(' ')[0]!);
    const loaded = new Set(this.kept.modules);
    if (modules.some((module) => !loaded.has(module))) this.dirty = true;
    if (this.kept.modules) for (const [i, module] of modules.entries()) if (!loaded.has(module)) {
      const flags = /\(([A-Z]+)\)$/.exec(lines[i]!.trim())?.[1] ?? '';
      this.add(now, `The kernel loaded the module ${module}`, { evt: { name: 'module_load', category: 'kernel' }, kernel: { module, unsigned: flags.includes('E'), foreign: flags.includes('O') } });
    }
    this.kept.modules = [...new Set([...loaded, ...modules])];
  }

  /** What was seen since the last report, so that the workspace knows how complete the picture is. */
  report(now = Date.now()) {
    if (!this.readFiles || now - this.reportedAt < REPORT_EVERY_MS) return;
    const { programs, repeated, skipped } = this.counts;
    const complete = now - this.audited < 2 * REPORT_EVERY_MS;
    this.add(now, `Watching ${this.processes.known.size} programs and ${this.watched.count} files`, {
      evt: { name: 'workload_report', category: 'agent' },
      workload: {
        programs, repeated, skipped, ended_unseen: complete ? 0 : this.processes.gone, running: this.processes.known.size, files: this.watched.count,
        method: complete ? 'audit' : 'proc', rights: this.seesAll() ? 'all' : 'own', seconds: this.reportedAt ? Math.round((now - this.reportedAt) / 1000) : 0, kernel: release(),
      },
    });
    this.reportedAt = now;
    this.counts = { programs: 0, repeated: 0, skipped: 0 };
    this.processes.gone = 0;
  }

  /** Hands over what is waiting. What was seen only counts as known once the workspace has it. */
  async flush(send: (events: WorkloadEvent[]) => Promise<void>) {
    while (this.queue.length) {
      const events = this.queue.slice(0, MOST_IN_ONE_REQUEST);
      await send(events);
      this.queue.splice(0, events.length);
    }
    this.save();
  }

  private started(program: Program | AuditedProgram, now: number) {
    // Both the audit log and /proc may tell of the same program.
    const line = commandLine(program.args);
    if (this.sent.get(program.pid) === line) return;
    this.sent.delete(program.pid);
    this.sent.set(program.pid, line);
    if (this.sent.size > 2000) this.sent.delete(this.sent.keys().next().value!);
    this.counts.programs++;

    const what = this.describe(program, line);
    const { process, usr, container, network } = what;
    const important = !!network || process.deleted || process.from_temp;
    const pattern = [process.name, process.executable, line.replace(/[0-9a-f-]{8,}|\d+/gi, '#'), process.parent_name, usr.name, container?.id, network?.destination.ip].join('\0');
    this.once(pattern, now, !!important, (count) => this.add(program.at || now, `${process.name}${process.parent_name ? ` started by ${process.parent_name}` : ' started'} as ${usr.name}: ${line}`, {
      evt: { name: 'process_start', category: 'process' }, ...what, ...(count && { repeated: count }),
    }));
  }

  private describe(program: Program | AuditedProgram, line = commandLine(program.args)) {
    const seen: Partial<Program> = 'deleted' in program ? program : this.processes.known.get(program.pid) ?? {};
    const name = 'name' in program ? program.name : seen.name ?? basename(program.file);
    const parents = this.processes.ancestors({ ...program, name } as Program);
    const script = INTERPRETER.test(name) ? program.args.slice(1).find((a) => !a.startsWith('-')) : undefined;
    const signedIn = this.accounts.user(program.login);
    return {
      process: {
        name, executable: program.file || undefined, command_line: line, pid: program.pid, parent_pid: program.parent,
        parent_name: parents[0]?.name, parent_command_line: parents[0] && commandLine(parents[0].args).slice(0, 300), ancestors: parents.map((p) => p.name),
        terminal: program.terminal, deleted: seen.deleted || undefined, from_temp: TEMPORARY.test(program.file) || TEMPORARY.test(script ?? '') || undefined,
        folder: 'folder' in program ? program.folder : undefined,
      },
      usr: { name: this.accounts.user(program.uid), id: String(program.uid), ...(signedIn && { login: signedIn }) },
      ...(seen.container && { container: { id: seen.container.slice(0, 12) } }),
      ...(seen.remote && !isLocal(seen.remote.ip) && { network: { destination: seen.remote } }),
    };
  }

  private fileChanged({ path, kind, what, before, after, at }: FileChange) {
    const state = (s?: FileState) => s && { sha256: s.sha256, size: s.size, mode: s.mode, owner: this.accounts.user(s.uid), group: this.accounts.group(s.gid) };
    const verb = { file_create: 'was created', file_write: 'was changed', file_delete: 'was deleted', file_attributes: `has new rights: ${after?.mode} ${this.accounts.user(after?.uid)}` }[what];
    this.add(at, `${path} ${verb}`, {
      evt: { name: what, category: 'file' },
      file: { path, kind, ...state(after ?? before), ...(before && after && { before: state(before) }), setuid: isSetuid(after) && !isSetuid(before) ? true : undefined },
      ...(this.isInstall(at) && { package_update: true }),
    });
  }

  private isInstall = (at: number) => this.installs.some((i) => at >= i.from - 3000 && at <= i.until + 10_000);

  /** The same thing is only told once in ten minutes, and then how often it happened. */
  private once(pattern: string, now: number, important: boolean, tell: (count: number) => void) {
    const before = this.repeated.get(pattern);
    if (before && now < before.until) {
      before.count++;
      this.counts.repeated++;
      return;
    }
    this.allowance = Math.min(MOST_AT_ONCE, this.allowance + ((now - this.allowanceAt) / 1000) * EVENTS_PER_SECOND);
    this.allowanceAt = now;
    if (this.allowance < 1 && !important) {
      this.counts.skipped++;
      return;
    }
    this.allowance--;
    this.repeated.delete(pattern);
    this.repeated.set(pattern, { until: now + REPEAT_AFTER_MS, count: 0 });
    if (this.repeated.size > MOST_REPEATED) this.repeated.delete(this.repeated.keys().next().value!);
    tell(before?.count ?? 0);
  }

  private add(at: number, message: string, attributes: Attributes) {
    if (this.queue.length >= MOST_QUEUED) this.counts.skipped++;
    else this.queue.push({ at, line: JSON.stringify({ message, ...attributes }) });
  }

  /** The number of the agent itself, as the watched machine counts. */
  private self() {
    try {
      return readlinkSync(`${this.root}/proc/self`);
    } catch {
      return undefined;
    }
  }

  private seesAll() {
    try {
      return !!readlinkSync(`${this.root}/proc/1/exe`);
    } catch {
      return false;
    }
  }

  private read(path: string) {
    try {
      return readFileSync(`${this.root}${path}`, 'utf8');
    } catch {
      return '';
    }
  }

  private load(): Partial<Kept> {
    try {
      return JSON.parse(readFileSync(this.options.stateFile, 'utf8')) as Kept;
    } catch {
      return {};
    }
  }

  private save() {
    if (!this.dirty) return;
    this.dirty = false;
    this.kept.files = this.watched.known();
    mkdirSync(dirname(this.options.stateFile), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.options.stateFile}.new`, JSON.stringify(this.kept), { mode: 0o600 });
    renameSync(`${this.options.stateFile}.new`, this.options.stateFile);
  }
}

const isLocal = (ip: string) => /^127\.|^::1$/.test(ip);
const isSetuid = (s?: FileState) => !!s && /^[2-7]/.test(s.mode);
const isInstaller = (p: Program) => [p.name, ...p.args.slice(0, 2).map((a) => basename(a))].some((name) => INSTALLER.test(name));
