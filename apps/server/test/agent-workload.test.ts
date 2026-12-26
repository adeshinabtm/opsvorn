// What the agent tells about programs, files, ports and kernel modules, on a made-up machine in a folder.
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Workload } from '../src/agent/workload';
import { socketAddress } from '../src/agent/workload/processes';
import { commandLine } from '../src/agent/workload/secrets';

const START = Date.parse('2026-06-01T10:00:00Z');
const BOOT = Date.parse('2026-06-01T00:00:00Z');
const CONTAINER = '4f1c'.padEnd(64, '9');

interface Running {
  pid: number;
  parent?: number;
  file: string;
  args: string[];
  uid?: number;
  login?: number;
  container?: string;
  /** The other end of the connection its input is. */
  input?: string;
  at?: number;
}

let root: string;
let now: number;
let watch: Workload;
let told: any[];

const put = (path: string, content: string, mode = 0o644) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
  chmodSync(join(root, path), mode);
};

function run({ pid, parent = 1, file, args, uid = 0, login = 4294967295, container, input, at = now }: Running) {
  const dir = `/proc/${pid}`;
  rmSync(join(root, dir), { recursive: true, force: true });
  put(`${dir}/status`, `Name:\t${file.split('/').at(-1)!.slice(0, 15)}\nTgid:\t${pid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  put(`${dir}/stat`, `${pid} (a (strange) name) S ${parent} ${pid} ${pid} 0 -1 ${'0 '.repeat(13)}${(at - BOOT) / 10} 0 0`);
  put(`${dir}/cmdline`, `${args.join('\0')}\0`);
  put(`${dir}/loginuid`, String(login));
  put(`${dir}/cgroup`, container ? `0::/system.slice/docker-${container}.scope\n` : '0::/init.scope\n');
  symlinkSync(file, join(root, dir, 'exe'));
  mkdirSync(join(root, dir, 'fd'));
  symlinkSync(input ? 'socket:[777]' : '/dev/null', join(root, dir, 'fd/0'));
  put(`${dir}/net/tcp`, `  sl  local_address rem_address   st\n   0: 0500000A:A001 ${input ?? '00000000:0000'} 01 0:0 0:0 0 0 0 777 1\n`);
  put('/proc/loadavg', `0.00 0.00 0.00 1/99 ${Math.max(pid, Number(readFileSync(join(root, 'proc/loadavg'), 'utf8').trim().split(' ').at(-1)))}\n`);
}

const listen = (...places: [address: string, inode: number][]) =>
  put('/proc/1/net/tcp', `  sl  local_address rem_address   st\n${places.map(([a, inode], i) => `   ${i}: ${a} 00000000:0000 0A 0:0 0:0 0 0 0 ${inode} 1\n`).join('')}`);

const start = () => (watch = new Workload({ root, stateFile: join(root, 'state/workload.json') }));

/** Lets time pass and returns what the agent told in it. */
async function pass(seconds: number, look: 'programs' | 'files' | 'ports' = 'programs') {
  now += seconds * 1000;
  told = [];
  await watch[look](now);
  await watch.flush(async (events) => void told.push(...events.map((e) => ({ at: e.at, ...JSON.parse(e.line) }))));
  return told;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'opsvorn-workload-'));
  now = START;
  put('/proc/loadavg', '0.00 0.00 0.00 1/99 0\n');
  put('/proc/stat', `cpu 1 2 3\nbtime ${BOOT / 1000}\n`);
  put('/proc/modules', 'ext4 737280 1 - Live 0x0000000000000000\n');
  put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nada:x:1000:1000::/home/ada:/bin/bash\nwww-data:x:33:33::/var/www:/usr/sbin/nologin\n');
  put('/etc/group', 'root:x:0:\nada:x:1000:\n');
  run({ pid: 1, parent: 0, file: '/usr/lib/systemd/systemd', args: ['/sbin/init'], at: BOOT });
  run({ pid: 40, file: '/usr/sbin/nginx', args: ['nginx: worker process'], uid: 33, at: BOOT });
  listen(['00000000:0050', 11]);
  start();
  expect(await pass(0)).toEqual([]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('programs', () => {
  it('tells what started, by whom and from where', async () => {
    run({ pid: 50, file: '/usr/bin/bash', args: ['-bash'], uid: 1000, login: 1000 });
    run({ pid: 51, parent: 50, file: '/usr/bin/mysql', args: ['mysql', '-u', 'root', '-phunter2', '--host', 'db 1'], login: 1000 });
    const [shell, client] = await pass(1);
    expect(shell.process).toMatchObject({ name: 'bash', parent_name: 'systemd', ancestors: ['systemd'] });
    expect(client).toMatchObject({
      at: START,
      evt: { name: 'process_start', category: 'process' },
      process: { name: 'mysql', executable: '/usr/bin/mysql', pid: 51, parent_pid: 50, parent_name: 'bash', parent_command_line: '-bash', ancestors: ['bash', 'systemd'] },
      usr: { name: 'root', id: '0', login: 'ada' },
    });
    expect(client.process.command_line).toBe("mysql -u root -p*** --host 'db 1'");
    expect(client.message).toBe("mysql started by bash as root: mysql -u root -p*** --host 'db 1'");
    expect(JSON.stringify(client)).not.toContain('hunter2');
  });

  it('marks shells on a connection, programs in temporary folders and deleted ones', async () => {
    run({ pid: 60, parent: 40, file: '/usr/bin/dash', args: ['sh', '-i'], uid: 33, input: '0A7100CB:115C', container: CONTAINER });
    run({ pid: 61, parent: 60, file: '/dev/shm/x (deleted)', args: ['./x'], uid: 33 });
    run({ pid: 62, parent: 60, file: '/usr/bin/python3.12', args: ['python3', '-u', '/tmp/a.py'], uid: 33 });
    const [shell, gone, script] = await pass(1);
    expect(shell).toMatchObject({ process: { name: 'dash', parent_name: 'nginx' }, usr: { name: 'www-data' }, network: { destination: { ip: '203.0.113.10', port: 4444 } }, container: { id: CONTAINER.slice(0, 12) } });
    expect(gone.process).toMatchObject({ name: 'x', executable: '/dev/shm/x', from_temp: true, deleted: true });
    expect(script.process).toMatchObject({ name: 'python3.12', from_temp: true });
    expect(script.process.deleted).toBeUndefined();
  });

  it('waits for the program a copy of its parent turns into, and ignores new titles', async () => {
    run({ pid: 70, parent: 40, file: '/usr/sbin/nginx', args: ['nginx: worker process'], uid: 33 });
    expect(await pass(0.1)).toEqual([]);
    run({ pid: 70, parent: 40, file: '/usr/bin/id', args: ['id'], uid: 33, at: START });
    expect((await pass(0.1)).map((t) => t.process.name)).toEqual(['id']);
    run({ pid: 40, file: '/usr/sbin/nginx', args: ['nginx: worker process is shutting down'], uid: 33, at: BOOT });
    expect(await pass(31)).toEqual([]);
  });

  it('tells the same thing once in ten minutes, and how often it happened', async () => {
    let pid = 100;
    const often = async (times: number) => {
      const all = [];
      for (let i = 0; i < times; i++) {
        run({ pid: ++pid, file: '/usr/bin/curl', args: ['curl', '-m', String(pid), 'http://localhost/health'] });
        all.push(...(await pass(10)));
      }
      return all;
    };
    expect((await often(20)).map((t) => t.repeated)).toEqual([undefined]);
    expect((await often(45)).map((t) => t.repeated)).toEqual([59]);
  });

  it('keeps important programs when there are too many at once', async () => {
    for (let pid = 1000; pid < 1700; pid++) run({ pid, file: `/usr/bin/tool-${String.fromCharCode(97 + (pid % 26), 97 + ((pid / 26) % 26))}`, args: ['tool'] });
    run({ pid: 1700, file: '/tmp/miner', args: ['/tmp/miner'] });
    const all = await pass(1);
    expect(all).toHaveLength(501);
    expect(all.at(-1).process.name).toBe('miner');
    await pass(0, 'files');
    watch.report(now);
    expect((await pass(0)).at(-1)).toMatchObject({ evt: { name: 'workload_report' }, workload: { programs: 701, skipped: 176, method: 'proc', rights: 'all', running: 703 } });
  });

  it('takes programs from the audit log too, without telling them twice', async () => {
    const at = (now / 1000).toFixed(3);
    const lines = [
      `type=SYSCALL msg=audit(${at}:91): arch=c000003e syscall=59 success=yes exit=0 a0=55 items=2 ppid=40 pid=80 auid=1000 uid=33 gid=33 euid=33 tty=(none) ses=2 comm="id" exe="/usr/bin/id" key="opsvorn-exec"`,
      `type=EXECVE msg=audit(${at}:91): argc=2 a0="id" a1=2D6E2061`,
      `type=CWD msg=audit(${at}:91): cwd="/var/www"`,
      `type=EOE msg=audit(${at}:91): `,
    ];
    watch.auditLines(lines, now);
    run({ pid: 80, parent: 40, file: '/usr/bin/id', args: ['id', '-n a'], uid: 33 });
    const all = await pass(0.2);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ process: { name: 'id', command_line: "id '-n a'", folder: '/var/www', parent_name: 'nginx' }, usr: { name: 'www-data', login: 'ada' } });
  });
});

describe('files', () => {
  beforeEach(async () => {
    put('/etc/sudoers', 'root ALL=(ALL) ALL\n', 0o440);
    put('/etc/cron.d/backup', '0 2 * * * root backup\n');
    put('/usr/bin/find', 'program');
    expect(await pass(0, 'files')).toEqual([]);
  });

  it('tells which files were created, changed and deleted, and how they were before', async () => {
    chmodSync(join(root, '/etc/sudoers'), 0o640);
    put('/etc/sudoers', 'root ALL=(ALL) ALL\neve ALL=(ALL) NOPASSWD: ALL\n', 0o440);
    put('/home/ada/.ssh/authorized_keys', 'ssh-ed25519 AAAA eve\n', 0o600);
    unlinkSync(join(root, '/etc/cron.d/backup'));
    chmodSync(join(root, '/usr/bin/find'), 0o4755);
    const all = Object.fromEntries((await pass(61, 'files')).map((t) => [t.file.path, t]));
    expect(Object.keys(all).sort()).toEqual(['/etc/cron.d/backup', '/etc/sudoers', '/home/ada/.ssh/authorized_keys', '/usr/bin/find']);
    expect(all['/etc/sudoers']).toMatchObject({ evt: { name: 'file_write', category: 'file' }, message: '/etc/sudoers was changed', file: { kind: 'accounts', size: 47, mode: '0440', before: { size: 19 } } });
    expect(all['/etc/sudoers'].file.sha256).not.toBe(all['/etc/sudoers'].file.before.sha256);
    expect(all['/home/ada/.ssh/authorized_keys']).toMatchObject({ evt: { name: 'file_create' }, file: { kind: 'login', mode: '0600' } });
    expect(all['/etc/cron.d/backup'].evt.name).toBe('file_delete');
    expect(all['/usr/bin/find']).toMatchObject({ evt: { name: 'file_attributes' }, file: { kind: 'programs', mode: '4755', setuid: true, before: { mode: '0644' } } });
    expect(JSON.stringify(all)).not.toContain('NOPASSWD');
    expect(await pass(61, 'files')).toEqual([]);
  });

  it('finds what changed while it was stopped, and tells it again when the workspace did not get it', async () => {
    put('/etc/ld.so.preload', '/tmp/evil.so\n');
    start();
    now += 60_000;
    await watch.files(now);
    await expect(watch.flush(async () => { throw new Error('no connection'); })).rejects.toThrow('no connection');
    start();
    expect((await pass(10, 'files')).map((t) => [t.file.path, t.evt.name])).toEqual([['/etc/ld.so.preload', 'file_create']]);
    start();
    expect(await pass(10, 'files')).toEqual([]);
  });

  it('sums up what a package manager changed, but not accounts', async () => {
    run({ pid: 90, file: '/usr/bin/dpkg', args: ['dpkg', '--unpack', 'coreutils.deb'] });
    await pass(1);
    for (const name of ['ls', 'cat', 'cp', 'mv', 'rm', 'dd']) put(`/usr/bin/${name}`, name);
    put('/etc/passwd', `${readFileSync(join(root, '/etc/passwd'), 'utf8')}postgres:x:101:101::/:/bin/false\n`);
    const at = Date.now();
    now = at;
    await pass(0);
    const all = await pass(1, 'files');
    expect(all.map((t) => t.evt.name).sort()).toEqual(['file_write', 'package_update']);
    expect(all.find((t) => t.files)).toMatchObject({ files: { count: 6 }, message: 'A package manager changed 6 files' });
    expect(all.find((t) => t.file)).toMatchObject({ file: { path: '/etc/passwd' }, package_update: true });
  });
});

describe('ports and kernel modules', () => {
  it('tells which program opened a port and who can reach it', async () => {
    expect(await pass(0, 'ports')).toEqual([]);
    run({ pid: 95, file: '/usr/bin/nc', args: ['nc', '-l', '9001'] });
    unlinkSync(join(root, '/proc/95/fd/0'));
    symlinkSync('socket:[12]', join(root, '/proc/95/fd/0'));
    await pass(1);
    listen(['00000000:0050', 11], ['00000000:2329', 12], ['0100007F:232A', 12]);
    const all = await pass(10, 'ports');
    expect(all.map((t) => [t.process.name, t.network])).toEqual([
      ['nc', { local: { ip: '0.0.0.0', port: 9001 }, reach: 'network' }],
      ['nc', { local: { ip: '127.0.0.1', port: 9002 }, reach: 'this machine' }],
    ]);
    expect(await pass(10, 'ports')).toEqual([]);
  });

  it('leaves out the ports of the agent itself', async () => {
    await pass(0, 'ports');
    run({ pid: 96, file: '/usr/bin/node', args: ['node', 'opsvorn-agent.mjs'] });
    unlinkSync(join(root, '/proc/96/fd/0'));
    symlinkSync('socket:[13]', join(root, '/proc/96/fd/0'));
    symlinkSync('96', join(root, '/proc/self'));
    await pass(1);
    listen(['00000000:0050', 11], ['0100007F:10DE', 13]);
    expect(await pass(10, 'ports')).toEqual([]);
  });

  it('tells about modules that are not signed or not part of the kernel', async () => {
    await pass(0, 'ports');
    put('/proc/modules', 'ext4 737280 1 - Live 0x0000000000000000\nrootkit 16384 0 - Live 0x0000000000000000 (OE)\n');
    expect(await pass(10, 'ports')).toMatchObject([{ evt: { name: 'module_load', category: 'kernel' }, kernel: { module: 'rootkit', unsigned: true, foreign: true } }]);
    expect(await pass(10, 'ports')).toEqual([]);
  });

  it('reads addresses as the kernel writes them', () => {
    expect(socketAddress('0100007F:1F90')).toEqual({ ip: '127.0.0.1', port: 8080 });
    expect(socketAddress('0000000000000000FFFF00000A0200C0:0016')).toEqual({ ip: '192.0.2.10', port: 22 });
    expect(socketAddress('B80D0120000000000000000001000000:01BB')).toEqual({ ip: '2001:db8::1', port: 443 });
    expect(socketAddress('00000000000000000000000001000000:0050')).toEqual({ ip: '::1', port: 80 });
  });
});

describe('secrets in command lines', () => {
  it.each([
    [['curl', '-u', 'ada:hunter2', 'https://example.test'], 'hunter2'],
    [['curl', '-H', 'Authorization: Bearer abc.def.ghi', 'https://example.test'], 'abc.def.ghi'],
    [['psql', 'postgres://ada:hunter2@db/shop'], 'hunter2'],
    [['env', 'API_KEY=hunter2', 'node', 'app.js'], 'hunter2'],
    [['tool', '--password', 'hunter2'], 'hunter2'],
    [['tool', '--token=hunter2'], 'hunter2'],
  ])('hides the one in %j', (args, secret) => {
    const line = commandLine(args);
    expect(line).not.toContain(secret);
    expect(line).toContain('***');
  });

  it('leaves everything else as it was typed', () => {
    expect(commandLine(['find', '/var/log', '-name', '*.gz', '-mtime', '+7'])).toBe('find /var/log -name *.gz -mtime +7');
    expect(commandLine(['git', 'log', '--author', 'Ada L'])).toBe("git log --author 'Ada L'");
  });
});

it.runIf(process.platform === 'linux')('sees a program start on this machine', async () => {
  const real = new Workload({ stateFile: join(root, 'state/real.json') });
  real.programs();
  const sleeping = spawn('sleep', ['5']);
  await new Promise((done) => setTimeout(done, 200));
  real.programs();
  const lines: string[] = [];
  await real.flush(async (events) => void lines.push(...events.map((e) => e.line)));
  sleeping.kill();
  expect(lines.map((l) => JSON.parse(l)).find((l) => l.process?.pid === sleeping.pid)).toMatchObject({ process: { name: expect.stringMatching(/sleep|coreutils/), command_line: 'sleep 5', parent_pid: process.pid } });
});
