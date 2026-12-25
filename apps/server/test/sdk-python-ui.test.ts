// Pure helpers behind the structured stack trace UI (apps/web/src/pages/apm/stack): repository
// links, frame paths and the `opsvorn.exception.frames` parser, plus the Python Runtime tab charts.
// The web app has no test runner, so they are tested here.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import pythonRuntime from '../../web/src/pages/apm/runtime/langs/python';
import { codeOriginOf, displayFile, framesOnly, latestExceptionFrames, packageOf, parseFrames } from '../../web/src/pages/apm/stack/frames';
import { fileUrl, normalizeFile, parseRepoUrl, repoPath, revisionUrl, rootsFrom, sourceOf, type SourceRef } from '../../web/src/pages/apm/stack/links';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('parseRepoUrl', () => {
  it('normalizes GitHub URLs in every clone syntax and drops credentials', () => {
    const want = { host: 'github', url: 'https://github.com/acme/shop', name: 'acme/shop' };
    for (const raw of [
      'https://github.com/acme/shop.git',
      'https://github.com/acme/shop/',
      'https://x-access-token:ghs_secret@github.com/acme/shop.git',
      'git@github.com:acme/shop.git',
      'ssh://git@github.com/acme/shop.git',
      'git+https://github.com/acme/shop.git',
      'git://github.com/acme/shop.git',
      'https://www.github.com/acme/shop/tree/main/src',
    ])
      expect(parseRepoUrl(raw), raw).toEqual(want);
    expect(JSON.stringify(parseRepoUrl('https://user:pass@github.example.com/acme/shop'))).not.toContain('pass');
  });

  it('keeps web ports and drops SSH ports', () => {
    expect(parseRepoUrl('https://github.example.com:8443/acme/shop.git')?.url).toBe('https://github.example.com:8443/acme/shop');
    expect(parseRepoUrl('ssh://git@gitlab.example.com:2222/team/shop.git')?.url).toBe('https://gitlab.example.com/team/shop');
    expect(parseRepoUrl('http://gitea.internal:3000/acme/shop')).toEqual({ host: 'gitea', url: 'http://gitea.internal:3000/acme/shop', name: 'acme/shop' });
  });

  it('supports GitLab subgroups and browse URLs', () => {
    expect(parseRepoUrl('git@gitlab.com:acme/platform/shop.git')).toEqual({ host: 'gitlab', url: 'https://gitlab.com/acme/platform/shop', name: 'acme/platform/shop' });
    expect(parseRepoUrl('https://gitlab.com/acme/platform/shop/-/tree/main')?.name).toBe('acme/platform/shop');
    expect(parseRepoUrl('https://gitlab.com/acme')).toBeNull();
  });

  it('supports Bitbucket Cloud and Bitbucket Server clone and browse URLs', () => {
    expect(parseRepoUrl('git@bitbucket.org:acme/shop.git')).toEqual({ host: 'bitbucket', url: 'https://bitbucket.org/acme/shop', name: 'acme/shop' });
    const server = { host: 'bitbucket-server', url: 'https://bitbucket.acme.io/projects/SHOP/repos/api', name: 'SHOP/api' };
    expect(parseRepoUrl('https://bitbucket.acme.io/scm/SHOP/api.git')).toEqual(server);
    expect(parseRepoUrl('https://bitbucket.acme.io/projects/SHOP/repos/api/browse')).toEqual(server);
    expect(parseRepoUrl('ssh://git@bitbucket.acme.io:7999/SHOP/api.git')).toEqual(server);
  });

  it('supports Azure DevOps HTTPS, SSH and visualstudio.com URLs', () => {
    const want = { host: 'azure', url: 'https://dev.azure.com/acme/Shop/_git/api', name: 'acme/Shop/api' };
    expect(parseRepoUrl('https://acme@dev.azure.com/acme/Shop/_git/api')).toEqual(want);
    expect(parseRepoUrl('git@ssh.dev.azure.com:v3/acme/Shop/api')).toEqual(want);
    expect(parseRepoUrl('acme@vs-ssh.visualstudio.com:v3/acme/Shop/api')).toEqual(want);
    expect(parseRepoUrl('https://acme.visualstudio.com/DefaultCollection/Shop/_git/api')).toEqual({
      host: 'azure',
      url: 'https://acme.visualstudio.com/DefaultCollection/Shop/_git/api',
      name: 'acme/Shop/api',
    });
    expect(parseRepoUrl('https://dev.azure.com/acme/_git')).toBeNull();
  });

  it('rejects unknown hosts, other schemes and junk', () => {
    for (const raw of ['https://git.example.com/acme/shop', 'file:///srv/git/shop.git', 'javascript:alert(1)', 'acme/shop', '', '   ', 'https://github.com/acme', 'https://github.com/../x'])
      expect(parseRepoUrl(raw), raw).toBeNull();
    expect(parseRepoUrl(undefined)).toBeNull();
  });
});

describe('fileUrl and revisionUrl', () => {
  const at = (url: string, revision = SHA): SourceRef => ({ repo: parseRepoUrl(url)!, revision });

  it('builds file links in each host format', () => {
    expect(fileUrl(at('https://github.com/acme/shop'), 'shop/views.py', 42)).toBe(`https://github.com/acme/shop/blob/${SHA}/shop/views.py#L42`);
    expect(fileUrl(at('https://gitlab.com/acme/platform/shop'), 'shop/views.py', 42)).toBe(`https://gitlab.com/acme/platform/shop/-/blob/${SHA}/shop/views.py#L42`);
    expect(fileUrl(at('https://bitbucket.org/acme/shop'), 'shop/views.py', 42)).toBe(`https://bitbucket.org/acme/shop/src/${SHA}/shop/views.py#lines-42`);
    expect(fileUrl(at('https://bitbucket.acme.io/scm/SHOP/api.git'), 'shop/views.py', 42)).toBe(
      `https://bitbucket.acme.io/projects/SHOP/repos/api/browse/shop/views.py?at=${SHA}#42`,
    );
    expect(fileUrl(at('https://codeberg.org/acme/shop'), 'shop/views.py', 42)).toBe(`https://codeberg.org/acme/shop/src/commit/${SHA}/shop/views.py#L42`);
    expect(fileUrl(at('https://dev.azure.com/acme/Shop/_git/api'), 'shop/views.py', 42)).toBe(
      `https://dev.azure.com/acme/Shop/_git/api?path=%2Fshop%2Fviews.py&version=GC${SHA}&line=42&lineEnd=43&lineStartColumn=1&lineEndColumn=1&lineStyle=plain&_a=contents`,
    );
    expect(fileUrl(at('https://dev.azure.com/acme/Shop/_git/api', 'v1.2.0'), 'a.py')).toBe('https://dev.azure.com/acme/Shop/_git/api?path=%2Fa.py&version=GTv1.2.0&_a=contents');
  });

  it('encodes paths and refuses unsafe paths and revisions', () => {
    const gh = at('https://github.com/acme/shop');
    expect(fileUrl(gh, './app/my file#1.py', 3)).toBe(`https://github.com/acme/shop/blob/${SHA}/app/my%20file%231.py#L3`);
    expect(fileUrl(gh, 'app/views.py', 0)).toBe(`https://github.com/acme/shop/blob/${SHA}/app/views.py`);
    expect(fileUrl(gh, '../etc/passwd', 1)).toBeNull();
    expect(fileUrl(gh, 'C:/app/views.py', 1)).toBeNull();
    expect(fileUrl(at('https://github.com/acme/shop', 'main?x=1'), 'a.py', 1)).toBeNull();
  });

  it('links the revision as a commit or a tree', () => {
    expect(revisionUrl(at('https://github.com/acme/shop'))).toBe(`https://github.com/acme/shop/commit/${SHA}`);
    expect(revisionUrl(at('https://github.com/acme/shop', 'release/1.2'))).toBe('https://github.com/acme/shop/tree/release%2F1.2');
    expect(revisionUrl(at('https://gitlab.com/acme/shop'))).toBe(`https://gitlab.com/acme/shop/-/commit/${SHA}`);
    expect(revisionUrl(at('https://dev.azure.com/acme/Shop/_git/api'))).toBe(`https://dev.azure.com/acme/Shop/_git/api/commit/${SHA}`);
  });
});

describe('sourceOf', () => {
  it('reads OpenTelemetry vcs.* and Datadog git.* attributes, resource first', () => {
    expect(sourceOf({ 'vcs.repository.url.full': 'git@github.com:acme/shop.git', 'vcs.ref.head.revision': SHA })).toEqual({
      repo: { host: 'github', url: 'https://github.com/acme/shop', name: 'acme/shop' },
      revision: SHA,
    });
    expect(sourceOf({}, { 'git.repository_url': 'https://gitlab.com/acme/shop', 'git.commit.sha': SHA })?.repo.host).toBe('gitlab');
    expect(sourceOf({ '_dd.git.repository_url': 'https://github.com/acme/a', '_dd.git.commit.sha': 'abc1234' }, { 'git.repository_url': 'https://github.com/acme/b' })?.repo.name).toBe(
      'acme/a',
    );
  });

  it('needs both a linkable repository and a revision', () => {
    expect(sourceOf({ 'vcs.repository.url.full': 'https://github.com/acme/shop' })).toBeNull();
    expect(sourceOf({ 'vcs.ref.head.revision': SHA })).toBeNull();
    expect(sourceOf({ 'vcs.repository.url.full': 'https://git.example.com/acme/shop', 'vcs.ref.head.revision': SHA })).toBeNull();
    expect(sourceOf({ 'vcs.repository.url.full': 'https://github.com/acme/shop', 'vcs.ref.head.revision': 'not a sha' })).toBeNull();
    expect(sourceOf(null)).toBeNull();
  });
});

describe('frame paths', () => {
  it('normalizes frame files', () => {
    expect(normalizeFile('file:///srv/app/dist/index.js')).toBe('/srv/app/dist/index.js');
    expect(normalizeFile('file:///C:/app/my%20dir/x.py')).toBe('C:/app/my dir/x.py');
    expect(normalizeFile('webpack:///./src/app.ts')).toBe('src/app.ts');
    expect(normalizeFile('webpack://shop/./src/app.ts')).toBe('./src/app.ts');
    expect(normalizeFile('C:\\app\\shop\\views.py')).toBe('C:/app/shop/views.py');
    for (const f of ['<frozen runpy>', '<string>', 'node:internal/process/task_queues', 'https://cdn.example.com/app.js', '', null]) expect(normalizeFile(f), String(f)).toBeNull();
  });

  it('learns repository roots from frames that carry both file and path', () => {
    expect(
      rootsFrom([
        { file: '/srv/app/shop/views.py', path: 'shop/views.py' },
        { file: '/srv/app/shop/api/v2/orders.py', path: 'shop/api/v2/orders.py' },
        { file: '/usr/lib/python3.12/json/decoder.py', path: null },
        { file: '/elsewhere/x.py', path: 'shop/x.py' },
      ]),
    ).toEqual(['/srv/app/']);
  });

  it('resolves repository-relative paths in priority order', () => {
    expect(repoPath('/srv/app/shop/views.py', 'shop/views.py', [], 'acme/shop')).toBe('shop/views.py');
    expect(repoPath('/build/42/src/shop/models.py', null, ['/build/42/src/'], 'acme/shop')).toBe('shop/models.py');
    expect(repoPath('/home/ci/work/shop/api/views.py', null, [], 'acme/shop')).toBe('api/views.py');
    expect(repoPath('/usr/src/app/api/views.py', null, [], 'acme/other')).toBe('api/views.py');
    expect(repoPath('/app/main.py', null)).toBe('main.py');
    expect(repoPath('src/index.ts', null)).toBe('src/index.ts');
    expect(repoPath('/opt/venv/lib/python3.12/site-packages/flask/app.py', null, [], 'acme/shop')).toBeNull();
    expect(repoPath('<frozen runpy>', null)).toBeNull();
  });
});

describe('parseFrames', () => {
  const frame = {
    function: 'checkout',
    file: '/srv/app/shop/views.py',
    line: 42,
    column: 9,
    module: 'shop.views',
    in_app: true,
    path: 'shop/views.py',
    context_line: '        total = price(cart) / count',
    pre_context: ['    def checkout(cart):', '        count = len(cart)'],
    post_context: ['        return total'],
    locals: { cart: '[]', count: '0', api_key: '[redacted]' },
  };

  it('parses the SDK JSON into camelCase frames', () => {
    const frames = parseFrames(JSON.stringify([{ function: '<module>', file: 'app.py', line: 3, module: '__main__', in_app: false }, frame]));
    expect(frames).toHaveLength(2);
    expect(frames![1]).toEqual({
      kind: 'frame',
      function: 'checkout',
      file: '/srv/app/shop/views.py',
      line: 42,
      column: 9,
      module: 'shop.views',
      inApp: true,
      path: 'shop/views.py',
      contextLine: '        total = price(cart) / count',
      preContext: ['    def checkout(cart):', '        count = len(cart)'],
      postContext: ['        return total'],
      locals: [
        ['cart', '[]'],
        ['count', '0'],
        ['api_key', '[redacted]'],
      ],
    });
    expect(frames![0]).toMatchObject({ inApp: false, column: null, path: null, contextLine: null, preContext: [], locals: null });
  });

  it('returns null for malformed or empty input', () => {
    for (const v of ['not json', '{"function":"x"}', '[]', '[1, null, "x", {}]', 42, null, undefined, { 0: frame }]) expect(parseFrames(v), JSON.stringify(v)).toBeNull();
  });

  it('accepts arrays and alternative key names, skipping bad entries', () => {
    const frames = parseFrames([null, { function: 'handler', filename: 'index.js', lineno: '7', colno: 3, inApp: true, vars: { n: 1, o: { a: [1] } } }, { line: 3 }]);
    expect(frames).toEqual([
      expect.objectContaining({ function: 'handler', file: 'index.js', line: 7, column: 3, inApp: true, locals: [['n', '1'], ['o', '{"a":[1]}']] }),
    ]);
  });

  it('caps frame counts, strings and context so a hostile payload stays small', () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ function: `f${i}`, file: 'a.py', line: i + 1 }));
    const entries = parseFrames(many)!;
    expect(entries).toHaveLength(501);
    expect(entries[100]).toEqual({ kind: 'omitted', count: 700 });
    const frames = framesOnly(entries);
    expect(frames).toHaveLength(500);
    expect(frames[0]!.function).toBe('f0');
    expect(frames[99]!.function).toBe('f99');
    expect(frames[100]!.function).toBe('f800');
    expect(frames[499]!.function).toBe('f1199');
    const [big] = framesOnly(parseFrames([{ ...frame, context_line: 'x'.repeat(10_000), pre_context: Array.from({ length: 100 }, (_, i) => `l${i}`), line: -1 }])!);
    expect(big!.contextLine!.length).toBeLessThan(2100);
    expect(big!.preContext).toHaveLength(25);
    expect(big!.preContext[24]).toBe('l99');
    expect(big!.line).toBeNull();
  });

  it('keeps the omitted and chained markers the SDKs insert between frames', () => {
    const marker = { function: '', file: '', line: 0, in_app: false };
    const f = (name: string) => ({ function: name, file: `/srv/app/${name}.py`, line: 1, in_app: true });
    const entries = parseFrames([
      f('load'),
      { ...marker, chained: 'cause', exception: "KeyError: 'sku'" },
      f('price'),
      { ...marker, omitted: 3 },
      f('checkout'),
      { ...marker, chained: 'context', exception: 'ValueError: bad' },
      f('handle'),
    ])!;
    expect(entries.map((e) => e.kind)).toEqual(['frame', 'chained', 'frame', 'omitted', 'frame', 'chained', 'frame']);
    expect(entries[1]).toEqual({ kind: 'chained', relation: 'cause', exception: "KeyError: 'sku'" });
    expect(entries[3]).toEqual({ kind: 'omitted', count: 3 });
    expect(entries[5]).toEqual({ kind: 'chained', relation: 'context', exception: 'ValueError: bad' });
    expect(framesOnly(entries).map((e) => e.function)).toEqual(['load', 'price', 'checkout', 'handle']);
  });

  it('drops markers that cannot be placed and stacks without frames', () => {
    const chained = (relation: string) => ({ function: '', file: '', line: 0, chained: relation });
    const entries = parseFrames([chained('cause'), { omitted: 2 }, { omitted: 3 }, { function: 'a', file: 'a.py' }, chained('cause'), chained('weird'), { function: 'b', file: 'b.py' }, chained('cause'), { omitted: 1 }])!;
    expect(entries).toEqual([
      { kind: 'omitted', count: 5 },
      expect.objectContaining({ kind: 'frame', function: 'a' }),
      { kind: 'chained', relation: 'cause', exception: null },
      expect.objectContaining({ kind: 'frame', function: 'b' }),
    ]);
    expect(parseFrames([chained('cause'), { omitted: 4 }])).toBeNull();
    expect(parseFrames([{ omitted: 0 }, { omitted: -2, function: 'x' }])![0]).toMatchObject({ kind: 'frame', function: 'x' });
  });
});

describe('latestExceptionFrames', () => {
  const ev = (name: string, frames?: unknown) => ({ name, attributes: frames === undefined ? {} : { 'opsvorn.exception.frames': JSON.stringify(frames) } });

  it('uses the latest exception event, as error tracking does', () => {
    const first = [{ function: 'first', file: 'a.py', line: 1 }];
    const last = [{ function: 'last', file: 'b.py', line: 2 }];
    expect(framesOnly(latestExceptionFrames([ev('exception', first), ev('log'), ev('exception', last), ev('retry')])!)[0]!.function).toBe('last');
    expect(latestExceptionFrames([ev('exception', first), ev('exception')])).toBeNull();
    expect(latestExceptionFrames([ev('log')])).toBeNull();
  });
});

describe('code origin and frame labels', () => {
  it('reads current and legacy code.* attributes', () => {
    expect(
      codeOriginOf({ 'code.function': 'OrderView.post', 'code.namespace': 'shop.views', 'code.file.path': '/srv/app/shop/views.py', 'code.line.number': 30, 'opsvorn.code.path': 'shop/views.py' }),
    ).toEqual({ function: 'OrderView.post', namespace: 'shop.views', file: '/srv/app/shop/views.py', path: 'shop/views.py', line: 30 });
    expect(codeOriginOf({ 'code.function': 'handler', 'code.filepath': 'src/index.js', 'code.lineno': '12' })).toMatchObject({ file: 'src/index.js', line: 12, path: null });
    expect(codeOriginOf({ 'http.route': '/x' })).toBeNull();
  });

  it('shortens library and stdlib files and names their package', () => {
    expect(displayFile('/opt/venv/lib/python3.12/site-packages/werkzeug/serving.py')).toBe('werkzeug/serving.py');
    expect(displayFile('/usr/lib/python3.12/json/decoder.py')).toBe('python3.12/json/decoder.py');
    expect(displayFile('/app/node_modules/@acme/db/dist/index.js')).toBe('@acme/db/dist/index.js');
    expect(displayFile('/srv/app/shop/views.py')).toBe('/srv/app/shop/views.py');
    expect(packageOf({ file: '/opt/venv/lib/python3.12/site-packages/werkzeug/serving.py', module: 'werkzeug.serving' })).toBe('werkzeug');
    expect(packageOf({ file: '/usr/lib/python3.12/socketserver.py', module: 'socketserver' })).toBe('socketserver');
    expect(packageOf({ file: '/app/node_modules/@acme/db/dist/index.js', module: null })).toBe('@acme/db');
    expect(packageOf({ file: '<frozen runpy>', module: 'runpy' })).toBe('runpy');
  });
});

describe('Python runtime charts', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

  it('chart exactly the metrics the SDK emits, as a plain import-free object', () => {
    const runtime = read('../../../sdks/python/opsvorn_sdk/runtime.py');
    const prefix = /^PREFIX = "([^"]+)"/m.exec(runtime)![1]!;
    const list = /def metric_names\(\)[\s\S]*?names = \[([\s\S]*?)\]/.exec(runtime)![1]!;
    const emitted = new Set([...list.matchAll(/"([^"]+)"/g)].map((m) => prefix + m[1]));
    expect(emitted.size).toBeGreaterThan(10);

    expect(read('../../web/src/pages/apm/runtime/langs/python.ts')).not.toMatch(/^\s*import\b/m);
    // The Runtime tab prints "<title> runtime" and links an empty Python service to the guide.
    expect(pythonRuntime).toMatchObject({ language: 'python', title: 'Python', guide: 'sdk-python' });
    expect(read('../../web/src/pages/data-sources/guides.tsx')).toContain(`id: '${pythonRuntime.guide}'`);
    const ids = pythonRuntime.charts.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const charted = new Set<string>();
    for (const chart of pythonRuntime.charts) {
      expect(chart.title && chart.description && chart.unit && chart.series.length, chart.id).toBeTruthy();
      for (const s of chart.series) {
        expect(['avg', 'max', 'min', 'sum', 'p50', 'p95', 'p99'], `${chart.id} ${s.metric}`).toContain(s.agg);
        expect(s.label, chart.id).toBeTruthy();
        charted.add(s.metric);
      }
    }
    expect([...charted].sort()).toEqual([...emitted].sort());
  });
});

describe('Python Get started guide', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const guides = read('../../web/src/pages/data-sources/guides.tsx');
  const guide = guides.slice(guides.indexOf('// ---- sdk-python guides'));
  const sdk = (rel: string) => read(`../../../sdks/python/opsvorn_sdk/${rel}`);

  it('names only settings, commands and APIs the SDK has', () => {
    expect(guide).toContain("id: 'sdk-python'");
    expect(guide).toContain("url(c, '/sdk/python/simple/')");

    const config = sdk('config.py');
    const vars = new Set(guide.match(/\b(?:OPSVORN|OTEL|DD)_[A-Z_]+\b/g));
    expect(vars.size).toBeGreaterThan(15);
    for (const name of vars) expect(config, name).toContain(`g("${name}")`);

    const usage = /^USAGE = """([\s\S]*?)"""/m.exec(sdk('commands/run.py'))![1]!;
    const flags = new Set([...guide.matchAll(/opsvorn-run (--[a-z]+)/g)].map((m) => m[1]!));
    expect(flags).toContain('--check');
    for (const flag of flags) expect(usage, flag).toContain(`  ${flag} `);

    const exported = /__all__ = \[([\s\S]*?)\]/.exec(sdk('__init__.py'))![1]!;
    for (const [, name] of guide.matchAll(/\bopsvorn_sdk\.([a-z_]+)/g)) {
      if (name === 'auto') expect(sdk('auto.py')).toMatch(/^init\(\)$/m);
      else expect(exported, name).toContain(`"${name}"`);
    }
  });
});
