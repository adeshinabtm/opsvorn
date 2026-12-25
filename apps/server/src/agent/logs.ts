import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readdir, readFile, rename, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const BATCH_LINES = 500;
/** The workspace shortens longer messages to this many characters. */
const LONGEST_LINE = 64 * 1024;
const MOST_FILES = 500;
/** Batches one file may send before the others get their turn. */
const MOST_BATCHES = 100;
/** A program can go on writing to its old file until it reopens its log. */
const QUIET_BEFORE_CLOSING_MS = 60_000;
const COMPRESSED = /\.(?:gz|bz2|xz|zst|zip)$/i;

/** The code of a system error such as ENOENT. */
const codeOf = (err: unknown) => (err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined);
const identity = (info: { dev: number; ino: number }) => `${info.dev}:${info.ino}`;

/** Whether a line belongs to the entry above it. A stack trace is one entry. */
function continues(line: string, entry: string): boolean {
  if (/^(?:\s|Caused by: )/.test(line)) return true;
  // Python names the error last, below the indented lines of its traceback.
  return entry.includes('Traceback (most recent call last):') && /\n\s.*$/.test(entry);
}

async function saveFile(path: string, text: string) {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text, { mode: 0o600 });
  await rename(temp, path);
}

/** The files that match a path in which any part may contain `*`. Reports directories that cannot be listed. */
async function matchingFiles(pattern: string, unreadable: (dir: string, err: unknown) => void): Promise<string[]> {
  if (!pattern.includes('*')) return [pattern];
  const { root } = parse(pattern);
  const parts = pattern.slice(root.length).split(/[\\/]+/);
  let found = [root];
  for (const [i, part] of parts.entries()) {
    if (!part.includes('*')) {
      found = found.map((dir) => join(dir, part));
      continue;
    }
    const last = i === parts.length - 1;
    const name = new RegExp(`^${part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    const next: string[] = [];
    for (const dir of found) {
      const entries = await readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
        if (codeOf(err) !== 'ENOENT') unreadable(dir, err);
        return [];
      });
      for (const entry of entries) {
        if (!name.test(entry.name) || entry.name.startsWith('.') || (last ? entry.isDirectory() || COMPRESSED.test(entry.name) : entry.isFile())) continue;
        next.push(join(dir, entry.name));
      }
    }
    found = next;
  }
  return found.sort();
}

interface Tail {
  path: string;
  pattern: string;
  handle: FileHandle;
  offset: number;
  /** The start of a line that is too long was sent. The rest of it is skipped. */
  skipping?: boolean;
  /** No configured path names this file any more, and it was last written to then. */
  leftAt?: number;
}

interface Saved {
  origin: string;
  /** Patterns that were looked at before. Files that match them for the first time are read from their start. */
  patterns: string[];
  /** Files that could not be read. What they already hold by the time they can is not collected. */
  unread: string[];
  files: Record<string, { path: string; pattern: string; offset: number }>;
}

/**
 * Follows log files. A file is known by its identity on disk, not by its name, so one that is renamed at
 * rotation is read to its end. Positions are saved once the workspace has taken the lines before them.
 */
export class LogFiles {
  /** What is wrong, by path. */
  readonly problems = new Map<string, string>();
  private readonly tails = new Map<string, Tail>();
  private readonly buffer = Buffer.alloc(256 * 1024);
  private readonly seen = new Set<string>();
  private readonly unread = new Set<string>();
  private started = false;
  private full = false;

  constructor(
    private readonly patterns: string[],
    private readonly stateFile: string,
    private readonly origin: string,
    private readonly send: (lines: string[], pattern: string) => Promise<void>,
    private readonly say: (line: string) => void,
    private readonly describe: (err: unknown) => string,
  ) {}

  /** Sends everything that was written since the last round. */
  async round() {
    const before = this.started ? {} : await this.load();
    const named = new Set<string>();
    const looked = new Set<string>();
    this.full = this.full && this.tails.size >= MOST_FILES;
    for (const pattern of this.patterns) {
      let complete = true;
      const files = await matchingFiles(pattern, (dir, err) => {
        complete = false;
        looked.add(dir);
        this.fails(dir, this.describe(err));
      });
      for (const path of files) {
        looked.add(path);
        await this.look(path, pattern, before, named);
      }
      if (complete) this.seen.add(pattern);
    }
    await this.findRotated(before);
    this.started = true;
    for (const [id, tail] of this.tails) {
      try {
        if (named.has(id)) delete tail.leftAt;
        else tail.leftAt ??= Date.now();
        if ((await tail.handle.stat()).size < tail.offset) tail.offset = 0;
        for (let i = 0; i < MOST_BATCHES && (await this.ship(tail)); i++) if (tail.leftAt) tail.leftAt = Date.now();
        if (tail.leftAt && Date.now() - tail.leftAt > QUIET_BEFORE_CLOSING_MS) {
          await this.ship(tail, true);
          this.tails.delete(id);
          await tail.handle.close();
        }
        this.works(tail.path);
      } catch (err) {
        if (!codeOf(err)) throw err;
        this.fails(tail.path, this.describe(err));
      }
      looked.add(tail.path);
    }
    for (const path of this.problems.keys()) if (!looked.has(path)) this.problems.delete(path);
    for (const path of this.unread) if (!looked.has(path)) this.unread.delete(path);
    await this.save();
  }

  private async look(path: string, pattern: string, before: Saved['files'], named: Set<string>) {
    try {
      let info = await stat(path);
      let id = identity(info);
      const known = this.tails.get(id);
      if (known) {
        known.path = path;
        named.add(id);
        return;
      }
      if (!info.isFile()) throw new Error('This is not a regular file.');
      if (this.tails.size >= MOST_FILES) {
        if (!this.full) this.say(`The agent follows up to ${MOST_FILES} log files at once. ${path} and any others have to wait.`);
        this.full = true;
        return;
      }
      // Someone who may write to a log directory must not get to choose what a root process reads.
      const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (process.getuid?.() === 0 ? constants.O_NOFOLLOW : 0));
      info = await handle.stat();
      id = identity(info);
      const isNew = !this.unread.delete(path) && this.seen.has(pattern);
      this.tails.set(id, { path, pattern, handle, offset: before[id]?.offset ?? (isNew ? 0 : info.size) });
      named.add(id);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') this.unread.add(path);
      if (codeOf(err) === 'ELOOP') return this.fails(path, 'This is a link to another file. The agent follows links only when it does not run as root.');
      if (codeOf(err) !== 'ENOENT') return this.fails(path, this.describe(err));
      this.problems.delete(path);
      if (!pattern.includes('*') && !this.seen.has(pattern)) this.say(`${path} does not exist yet. Its lines are collected once it does.`);
    }
  }

  /** Finds files that were rotated while the agent was not running. They still have lines to send. */
  private async findRotated(before: Saved['files']) {
    for (const [id, file] of Object.entries(before)) {
      if (this.tails.has(id) || !this.patterns.includes(file.pattern)) continue;
      const dir = dirname(file.path);
      for (const name of await readdir(dir).catch(() => [])) {
        const path = join(dir, name);
        const info = await stat(path).catch(() => null);
        if (!info?.isFile() || identity(info) !== id) continue;
        const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
        if (handle) this.tails.set(id, { path, pattern: file.pattern, handle, offset: file.offset, leftAt: Date.now() });
        break;
      }
    }
  }

  /** Sends the next lines of a file. False when it has no complete line left. */
  private async ship(tail: Tail, unfinished = false): Promise<boolean> {
    const { bytesRead } = await tail.handle.read(this.buffer, 0, this.buffer.length, tail.offset);
    const lines: string[] = [];
    let end = 0;
    for (;;) {
      const newline = this.buffer.indexOf(10, end);
      if (newline < 0 || newline >= bytesRead) break;
      const line = this.buffer.toString('utf8', end, newline).trimEnd();
      const above = lines.at(-1);
      if (above && line && continues(line, above)) lines[lines.length - 1] = `${above}\n${line}`;
      else if (lines.length >= BATCH_LINES) break;
      else if (line && !tail.skipping) lines.push(line);
      tail.skipping = false;
      end = newline + 1;
    }
    if (!end && bytesRead && (unfinished || bytesRead === this.buffer.length)) {
      if (!tail.skipping) lines.push(this.buffer.toString('utf8', 0, Math.min(bytesRead, LONGEST_LINE)));
      tail.skipping = !unfinished;
      end = bytesRead;
    }
    if (!end) return false;
    if (lines.length) await this.send(lines, tail.pattern);
    tail.offset += end;
    await this.save();
    return true;
  }

  private fails(path: string, problem: string) {
    if (this.problems.get(path) !== problem) this.say(`Cannot collect ${path}: ${problem}`);
    this.problems.set(path, problem);
  }

  private works(path: string) {
    if (this.problems.delete(path)) this.say(`Collecting ${path} again.`);
  }

  private async load(): Promise<Saved['files']> {
    try {
      const saved: Saved = JSON.parse(await readFile(this.stateFile, 'utf8'));
      if (saved.origin !== this.origin) return {};
      for (const pattern of saved.patterns) if (this.patterns.includes(pattern)) this.seen.add(pattern);
      for (const path of saved.unread) this.unread.add(path);
      return saved.files;
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') this.say(`Cannot read the saved log positions, so collection starts with new lines. ${this.describe(err)}`);
      this.seen.clear();
      return {};
    }
  }

  private lastSaved = '';
  private async save() {
    const files = Object.fromEntries([...this.tails].map(([id, t]) => [id, { path: t.path, pattern: t.pattern, offset: t.offset }]));
    const text = JSON.stringify({ origin: this.origin, patterns: [...this.seen], unread: [...this.unread], files } satisfies Saved);
    if (text === this.lastSaved) return;
    await saveFile(this.stateFile, text);
    this.lastSaved = text;
  }
}

const startedAt = Math.floor(Date.now() / 1000);

export interface JournalEntry {
  message: string;
  service: string | undefined;
  /** A syslog severity, when it says something: all that a service prints is "info", all that a container prints to stderr is an error. */
  status: string | undefined;
  timestamp: number;
}

function journalEntry(line: string): JournalEntry & { cursor: string } {
  const e: Record<string, unknown> = JSON.parse(line);
  const text = (v: unknown) => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'number' ? Buffer.from(v).toString('utf8') : '');
  const container = text(e.CONTAINER_NAME);
  // What people start in a terminal runs in a scope, such as session-4.scope, that says nothing about the program.
  const unit = /^(.+)\.service$/.exec(text(e._SYSTEMD_UNIT))?.[1];
  return {
    message: text(e.MESSAGE),
    service: container || unit || text(e.SYSLOG_IDENTIFIER) || undefined,
    status: container || e.PRIORITY === '6' ? undefined : text(e.PRIORITY) || undefined,
    timestamp: Math.round(Number(e.__REALTIME_TIMESTAMP) / 1000),
    cursor: text(e.__CURSOR),
  };
}

/**
 * Follows the systemd journal, the only place where many services write. It starts with new entries and
 * goes on from the last one the workspace took. Throws when the journal cannot be read.
 */
export async function followJournal(stateFile: string, send: (entries: JournalEntry[]) => Promise<void>, signal: AbortSignal): Promise<void> {
  let cursor = await readFile(stateFile, 'utf8').catch(() => '');
  const from = cursor ? `--after-cursor=${cursor}` : `--since=@${startedAt}`;
  const proc = spawn('journalctl', ['--follow', '--no-tail', '--all', '--output=json', from], { stdio: ['ignore', 'pipe', 'pipe'], signal });
  let complaint = '';
  proc.stderr.setEncoding('utf8').on('data', (text: string) => { complaint = (complaint + text).slice(-300); });
  const ended = new Promise<Error>((resolve) => {
    proc.once('error', (err) => resolve(codeOf(err) === 'ENOENT' ? new Error('This machine has no journalctl command.') : err));
    proc.once('close', (code) => resolve(new Error(complaint.trim() || `journalctl stopped with code ${code}.`)));
  });
  try {
    let rest = '';
    for await (const data of proc.stdout.setEncoding('utf8')) {
      const lines = (rest + data).split('\n');
      rest = lines.pop() ?? '';
      const entries = lines.filter(Boolean).map(journalEntry);
      const last = entries.at(-1);
      if (!last) continue;
      const messages = entries.filter((e) => e.message);
      if (messages.length) await send(messages);
      cursor = last.cursor;
      await saveFile(stateFile, cursor);
      // Entries gather meanwhile, so a quiet machine does not send each one on its own.
      if (data.length < 32 * 1024) await sleep(1000, undefined, { signal });
    }
    throw await ended;
  } finally {
    proc.kill();
  }
}
