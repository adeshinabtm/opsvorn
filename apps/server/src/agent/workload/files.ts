// Files that decide who may use this machine and what it runs. Their state is compared with the one kept on
// disk, so changes made while the agent was stopped are found too. Contents never leave the machine.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, statSync, type Stats } from 'node:fs';
import { pipeline } from 'node:stream/promises';

export type FileKind = 'accounts' | 'login' | 'startup' | 'libraries' | 'network' | 'programs' | 'own';

/** `*` stands for one name in a folder. */
const WATCHED: Record<Exclude<FileKind, 'own'>, string[]> = {
  accounts: ['/etc/passwd', '/etc/shadow', '/etc/group', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d/*'],
  login: [
    '/etc/ssh/sshd_config', '/etc/ssh/sshd_config.d/*', '/etc/pam.conf', '/etc/pam.d/*', '/etc/security/*.conf',
    '/root/.ssh/authorized_keys', '/root/.ssh/authorized_keys2', '/home/*/.ssh/authorized_keys', '/home/*/.ssh/authorized_keys2',
  ],
  startup: [
    '/etc/crontab', '/etc/anacrontab', '/etc/cron.d/*', '/etc/cron.hourly/*', '/etc/cron.daily/*', '/etc/cron.weekly/*', '/etc/cron.monthly/*',
    '/var/spool/cron/*', '/var/spool/cron/crontabs/*', '/etc/systemd/system/*', '/etc/systemd/system/*/*', '/usr/local/lib/systemd/system/*',
    '/etc/init.d/*', '/etc/rc.local', '/etc/profile', '/etc/profile.d/*', '/etc/bash.bashrc', '/etc/bashrc', '/etc/environment',
    '/root/.bashrc', '/root/.profile', '/root/.bash_profile', '/etc/modules', '/etc/modules-load.d/*',
  ],
  libraries: ['/etc/ld.so.preload', '/etc/ld.so.conf', '/etc/ld.so.conf.d/*'],
  network: ['/etc/hosts', '/etc/nsswitch.conf'],
  programs: ['/bin/*', '/sbin/*', '/usr/bin/*', '/usr/sbin/*', '/usr/local/bin/*', '/usr/local/sbin/*'],
};

export interface FileState {
  size: number;
  /** In octal digits, such as 0644. */
  mode: string;
  uid: number;
  gid: number;
  written: number;
  /** Unlike the time it was written, programs can't set this one. */
  changed: number;
  inode: number;
  sha256?: string;
}

export interface FileChange {
  path: string;
  kind: FileKind;
  what: 'file_create' | 'file_write' | 'file_attributes' | 'file_delete';
  before?: FileState;
  after?: FileState;
  /** When it happened as far as known, in milliseconds. */
  at: number;
}

const LARGEST_READ = 64 * 1024 * 1024;
/** Beyond this many files with one pattern, the rest isn't watched. */
const MOST_FILES = 20_000;
const YIELD_EVERY = 500;

const attempt = <T>(what: () => T): T | undefined => {
  try {
    return what();
  } catch {
    return undefined;
  }
};

async function hash(path: string, size: number): Promise<string | undefined> {
  if (size > LARGEST_READ) return undefined;
  const sum = createHash('sha256');
  try {
    await pipeline(createReadStream(path, { end: LARGEST_READ }), sum);
    return sum.digest('hex');
  } catch {
    return undefined;
  }
}

/** The files a pattern stands for, and folders it led through. */
function* matching(root: string, pattern: string): Generator<string> {
  const walk = function* (dir: string, parts: string[]): Generator<string> {
    const [part = '', ...rest] = parts;
    if (!part.includes('*')) {
      if (rest.length) yield* walk(`${dir}/${part}`, rest);
      else yield `${dir}/${part}`;
      return;
    }
    const like = new RegExp(`^${part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    for (const name of attempt(() => readdirSync(`${root}${dir}`)) ?? []) {
      if (!like.test(name)) continue;
      if (rest.length) yield* walk(`${dir}/${name}`, rest);
      else yield `${dir}/${name}`;
    }
  };
  yield* walk('', pattern.split('/').slice(1));
}

export class WatchedFiles {
  /** By path. Undefined until the first round has taken stock. */
  private states: Map<string, FileState> | undefined;
  private readonly patterns: [FileKind, string][];
  count = 0;

  constructor(private readonly root = '', own: string[] = [], known?: Record<string, FileState>) {
    this.patterns = [...Object.entries(WATCHED).flatMap(([kind, all]) => all.map((p): [FileKind, string] => [kind as FileKind, p])), ...own.map((p): [FileKind, string] => ['own', p])];
    if (known) this.states = new Map(Object.entries(known));
  }

  /** What the next start of the agent compares with. */
  known(): Record<string, FileState> {
    return Object.fromEntries(this.states ?? []);
  }

  /** The changes since the last call. The first call ever only takes stock. */
  async round(programs = true, now = Date.now()): Promise<FileChange[]> {
    const before = this.states;
    const after = new Map<string, FileState>();
    const changes: FileChange[] = [];
    const folders = new Set<string>();
    let looked = 0;
    for (const [kind, pattern] of this.patterns) {
      if (kind === 'programs') {
        if (!programs) continue;
        // On most systems /bin is /usr/bin.
        const dir = `${this.root}${pattern.slice(0, -2)}`;
        if (attempt(() => lstatSync(dir))?.isSymbolicLink()) continue;
      }
      let files = 0;
      for (const path of matching(this.root, pattern)) {
        if (after.has(path) || folders.has(path) || ++files > MOST_FILES) continue;
        if (++looked % YIELD_EVERY === 0) await new Promise(setImmediate);
        const stats = this.stats(path);
        if (!stats) continue;
        if (stats.isDirectory()) {
          folders.add(path);
          continue;
        }
        const old = before?.get(path);
        const state = stateOf(stats);
        if (old && old.changed === state.changed && old.inode === state.inode && old.size === state.size) {
          after.set(path, old);
          continue;
        }
        // Reading every program of a system takes long, so theirs are only read once they changed.
        if (stats.isFile() && (before || kind !== 'programs')) state.sha256 = await hash(`${this.root}${path}`, state.size);
        after.set(path, state);
        if (!before) continue;
        const what = !old ? 'file_create' : rewritten(old, state) ? 'file_write' : sameRights(old, state) ? undefined : 'file_attributes';
        if (what) changes.push({ path, kind, what, before: old, after: state, at: Math.min(now, state.changed) });
      }
    }
    for (const [path, state] of before ?? []) {
      if (after.has(path)) continue;
      const kind = this.kindOf(path);
      if (kind === 'programs' && !programs) after.set(path, state);
      else if (kind) changes.push({ path, kind, what: 'file_delete', before: state, at: now });
    }
    this.states = after;
    this.count = after.size;
    return changes;
  }

  /** The time and owner of a file behind a link are those of the link and its target together. */
  private stats(path: string): Stats | undefined {
    const link = attempt(() => lstatSync(`${this.root}${path}`));
    return link?.isSymbolicLink() && !this.root ? attempt(() => statSync(path)) ?? link : link;
  }

  private kindOf(path: string): FileKind | undefined {
    return this.patterns.find(([, pattern]) => new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(path))?.[0];
  }
}

const stateOf = (s: Stats): FileState => ({ size: s.size, mode: (s.mode & 0o7777).toString(8).padStart(4, '0'), uid: s.uid, gid: s.gid, written: Math.round(s.mtimeMs), changed: Math.round(s.ctimeMs), inode: s.ino });

const sameRights = (a: FileState, b: FileState) => a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;

/** Many tools write a file again with the same contents. Without both sums, the time and place have to do. */
const rewritten = (a: FileState, b: FileState) =>
  a.sha256 && b.sha256 ? a.sha256 !== b.sha256 : a.size !== b.size || a.written !== b.written || a.inode !== b.inode;
