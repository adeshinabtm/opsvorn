'use strict';

// Live debugger: probes created in Opsvorn reach a running process, which reports messages, metrics
// and variables without being changed, slowed down or kept from exiting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REGISTER_CJS, startReceiver, runNode, sdkEnv, lineOf } = require('./helpers');
const { evaluate, display, Recorder } = require('../lib/probe-values');

const HERE = lineOf('debugged.cjs', '// here');
const v = (name) => ['var', name];
const get = (ast, ...names) => names.reduce((a, n) => ['get', a, n], ast);
let ids = 0;
const probe = (p) => ({ id: `p${++ids}`, revision: 1, kind: 'log', file: 'fixtures/debugged.cjs', line: HERE, message: ['here'], expiresAt: Date.now() + 60_000, ...p });

/** Runs an app with these probes until `done` holds for what it sent; it then has to exit by itself. */
async function debug(probes, done, { env = {}, args = ['debugged.cjs'], cwd, attended = false } = {}) {
  let list = probes;
  const receiver = await startReceiver({
    respond: (r) => {
      if (r.path !== '/v1/debugger/probes') return undefined;
      const etag = JSON.stringify(list.map((p) => p.id).join());
      return r.headers['if-none-match'] === etag ? { status: 304, headers: { etag } } : { status: 200, headers: { etag, 'content-type': 'application/json' }, body: JSON.stringify({ probes: list }) };
    },
  });
  const sent = {
    receiver,
    set: (p) => (list = p),
    snapshots: () => receiver.requests.filter((r) => r.path === '/v1/debugger/snapshots').flatMap((r) => r.json.snapshots),
    status: (id) => receiver.requests.filter((r) => r.path === '/v1/debugger/status').flatMap((r) => r.json.probes).filter((p) => p.id === id).at(-1),
  };
  let child;
  const running = runNode(['-r', REGISTER_CJS, ...args], {
    cwd,
    env: sdkEnv(receiver, { OPSVORN_DEBUGGER: 'true', OPSVORN_SERVICE: 'checkout', OPSVORN_ENV: 'prod', OPSVORN_VERSION: '2.1.0', ...env }),
    onSpawn: (c) => (child = c),
  });
  try {
    await receiver.waitFor(() => done(sent), 30_000);
  } finally {
    child.kill('SIGTERM');
    sent.run = await running;
    await receiver.close();
  }
  assert.equal(sent.run.code, 0, sent.run.stderr);
  if (!attended) assert.equal(sent.run.stderr, '', 'Node must not wait for a debugger at exit');
  return sent;
}

test('a log point records messages, variables and the stack of matching runs', async () => {
  const p = probe({
    condition: ['&&', ['==', get(v('order'), 'coupon'), ['lit', 'SAVE10']], ['>', ['len', get(v('order'), 'items')], ['lit', 1]]],
    message: ['Order ', get(v('order'), 'id'), ' saves ', v('percent'), '% with ', get(v('order'), 'card', 'cvv'), ' ', v('rate')],
    capture: true,
  });
  const sent = await debug([p], (s) => s.snapshots().filter((x) => x.variables).length >= 2 && s.status(p.id)?.hits > 0);
  assert.equal(sent.run.stdout, '', 'neither getters nor toJSON() may run, and results stay the same');

  const status = sent.status(p.id);
  assert.equal(status.state, 'installed');
  assert.match(status.file, /fixtures\/debugged\.cjs$/);
  assert.equal(status.line, HERE);
  assert.match(status.source.find((l) => l.line === HERE).text, /return order\.amount/);

  const all = sent.snapshots();
  assert.ok(all.length > 5, 'every matching run has a message');
  for (const s of all) assert.match(s.message, /^Order \d*[02468] saves 10% with ••• \{percent: 10\}$/);
  assert.ok(all.every((s) => /^[0-9a-f]{32}$/.test(s.trace) && s.probe === p.id));

  const s = all.find((x) => x.variables);
  assert.deepEqual(Object.keys(s.variables).slice(0, 3).sort(), ['order', 'percent', 'rate'], 'the function’s variables come first');
  const { type, fields } = s.variables.order;
  assert.equal(type, 'Order');
  assert.deepEqual(fields.coupon, { type: 'string', value: 'SAVE10' });
  assert.deepEqual(fields.items.items[0].fields.sku, { type: 'string', value: 'mug' });
  assert.deepEqual(fields.apiToken, { type: 'string', skipped: 'redacted' });
  assert.deepEqual(fields.card.fields.cvv, { type: 'number', skipped: 'redacted' });
  assert.equal(s.variables.rates.entries[0][0].value, 'SAVE10');
  assert.equal(s.stack[0].function, 'discount');
  assert.equal(s.stack[0].line, HERE);
  assert.ok(!JSON.stringify(sent.snapshots()).includes('tok_live_1'));
});

test('metric points count runs and record values', async () => {
  const count = probe({ kind: 'metric', message: undefined, metric: { name: 'orders.without_coupon', type: 'count' }, condition: ['!', get(v('order'), 'coupon')] });
  const amount = probe({ kind: 'metric', message: undefined, metric: { name: 'orders.amount', type: 'distribution', value: get(v('order'), 'amount') } });
  const sent = await debug([count, amount], (s) => s.status(amount.id)?.hits > 0, { env: { EXIT: 'now' } });
  const by = (name) => sent.receiver.metrics().find((m) => m.name === name);
  assert.ok(Number(by('orders.without_coupon').points[0].asInt ?? by('orders.without_coupon').points[0].asDouble) > 0);
  assert.equal(by('orders.amount').type, 'exponentialHistogram');
  assert.ok(by('orders.amount').points[0].min > 100);
  assert.equal(sent.snapshots().length, 0);
});

test('probes wait for their file, explain what is wrong and can be replaced', async () => {
  const late = probe({ file: 'debugged-late.cjs', line: 6, message: ['ticks ', get(v('state'), 'ticks')] });
  const beyond = probe({ line: 900 });
  const wrong = probe({ message: ['x ', v('ordr')] });
  const never = probe({ file: 'nowhere.cjs' });
  const word = probe({ message: [v('class')] });
  const sent = await debug([late, beyond, wrong, never, word], (s) => {
    if (s.snapshots().some((x) => x.probe === late.id) && s.status(wrong.id)?.state === 'error') s.set([{ ...wrong, revision: 2, message: ['ok'] }]);
    return s.snapshots().some((x) => x.message === 'ok');
  });
  assert.ok(sent.snapshots().some((x) => x.probe === late.id && x.message === 'ticks 3'));
  assert.match(sent.status(beyond.id).message, /debugged\.cjs has no code in line 900 or below/);
  const problems = sent.receiver.requests.filter((r) => r.path === '/v1/debugger/status').flatMap((r) => r.json.probes);
  assert.ok(problems.some((p) => p.id === wrong.id && p.message === 'there is no variable “ordr” in this line'));
  assert.ok(problems.some((p) => p.id === word.id && p.message === '“class” isn’t a variable'));
  assert.equal(sent.status(never.id).state, 'waiting');
  const last = sent.snapshots().findIndex((x) => x.message === 'ok');
  assert.ok(sent.snapshots().slice(last).every((x) => x.message === 'ok'), 'removed probes stop');
});

test('a line that runs all the time is only looked at now and then', async () => {
  const hot = probe({ line: lineOf('debugged.cjs', '// hot'), kind: 'metric', message: undefined, metric: { name: 'sums', type: 'count' } });
  const sent = await debug([hot], (s) => s.status(hot.id)?.state === 'sampled' && s.receiver.requests.length > 3, { env: { HOT: '1' } });
  assert.ok(sent.run.ms < 25_000, `2,000,000 runs per round took too long: ${sent.run.ms} ms`);
});

test('lines of TypeScript modules are found through source maps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsvorn-debugger-'));
  try {
    fs.mkdirSync(path.join(dir, 'dist'));
    // Generated line 3 is line 7 of src/price.ts; generated line 2 is line 5.
    const map = { version: 3, sources: ['../src/price.ts'], sourcesContent: ['a\nb\nc\nd\nfunction price(x: number) {\n\n  return x * 2;\n}\n'], mappings: ';AAIA;IAEI' };
    fs.writeFileSync(path.join(dir, 'dist/price.mjs'), `export {};\nfunction price(x) {\n    return x * 2;\n}\nconst t = setInterval(() => price(21), 10);\nprocess.on('SIGTERM', () => clearInterval(t));\n//# sourceMappingURL=price.mjs.map\n`);
    fs.writeFileSync(path.join(dir, 'dist/price.mjs.map'), JSON.stringify(map));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"price"}');
    const p = probe({ file: 'src/price.ts', line: 6, message: ['x is ', v('x')], capture: true });
    const sent = await debug([p], (s) => s.snapshots().some((x) => x.variables), { cwd: dir, args: ['dist/price.mjs'] });
    assert.deepEqual([sent.status(p.id).file, sent.status(p.id).line], ['src/price.ts', 7], 'the next line with code');
    assert.equal(sent.status(p.id).source.find((l) => l.line === 7).text, '  return x * 2;');
    const s = sent.snapshots().find((x) => x.variables);
    assert.equal(s.message, 'x is 21');
    assert.deepEqual([s.stack[0].file, s.stack[0].line], ['src/price.ts', 7]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probes rest while another debugger may be attached', async () => {
  const p = probe({ capture: true });
  const sent = await debug([p], (s) => s.status(p.id), { args: ['--inspect=127.0.0.1:0', 'debugged.cjs'], attended: true });
  assert.equal(sent.status(p.id).state, 'error');
  assert.match(sent.status(p.id).message, /open to another debugger/);
  assert.equal(sent.snapshots().length, 0);
});

test('without OPSVORN_DEBUGGER nothing is polled', async () => {
  const receiver = await startReceiver();
  const run = await runNode(['-r', REGISTER_CJS, '-e', 'setTimeout(() => {}, 300)'], { env: sdkEnv(receiver) });
  await receiver.close();
  assert.equal(run.code, 0);
  assert.ok(!receiver.requests.some((r) => r.path.startsWith('/v1/debugger')));
});

test('expressions compare and calculate without surprises', () => {
  const none = new Set();
  const vars = { n: 7, text: 'mug', list: [1, 'two'], map: new Map([['a', { b: 1 }]]), set: new Set([3]), nothing: null, user: { password: 'x', tokens: 12 }, big: 5n };
  const run = (ast) => evaluate(ast, (name) => vars[name], none);
  assert.equal(run(['+', v('n'), ['lit', 1]]), 8);
  assert.equal(run(['/', v('n'), ['lit', 0]]), null);
  assert.equal(run(['at', v('list'), ['neg', ['lit', 1]]]), 'two');
  assert.equal(run(get(v('map'), 'a', 'b')), 1);
  assert.equal(run(get(v('nothing'), 'a', 'b')), null);
  assert.equal(run(['>', v('nothing'), ['lit', 1]]), false);
  assert.equal(run(['==', v('nothing'), ['lit', null]]), true);
  assert.equal(run(['==', v('n'), ['lit', '7']]), false);
  assert.equal(run(['==', v('big'), ['lit', 5]]), true);
  assert.equal(run(['contains', v('set'), ['lit', 3]]), true);
  assert.equal(run(['contains', v('list'), ['lit', 'two']]), true);
  assert.equal(run(['startsWith', v('text'), ['lit', 'mu']]), true);
  assert.equal(run(['||', v('text'), ['*', v('text'), ['lit', 2]]]), true, 'the second part isn’t looked at');
  assert.equal(run(get(v('user'), 'tokens')), 12, 'numbers of tokens are no secret');
  assert.throws(() => run(['==', get(v('user'), 'password'), ['lit', 'x']]), /hidden value/);
  assert.throws(() => run(['<', v('text'), ['lit', 2]]), /needs numbers/);
  assert.throws(() => run(get({ 0: 'var', 1: 'p', length: 2 }, 'x') && ['get', ['lit', new Proxy({}, {})], 'x']), /Proxy/);
  assert.equal(display({ a: 1, b: [1, 2], c: { d: 1 } }, none), '{a: 1, b: Array(2), c: Object {…}}');
});

test('secrets stay hidden wherever they are', () => {
  const recorded = (/** @type {unknown} */ v) => JSON.stringify(new Recorder(new Set()).value(v));
  for (const v of [
    { headers: { Cookie: 'hunter2' } }, ['Host', 'shop', 'Cookie', 'hunter2'], [['authorization', 'hunter2']], new Map([['apiKey', 'hunter2']]),
    'postgres://app:hunter2@db/orders', 'send Bearer hunter2-hunter2',
  ]) assert.doesNotMatch(recorded(v), /hunter2/);
  assert.match(recorded(['Accept', 'text/html']), /text\/html/);
  assert.equal(display('redis://:hunter2@cache:6379', new Set()), 'redis://:•••@cache:6379');
  const at = (/** @type {number} */ i) => evaluate(['at', ['var', 'raw'], ['lit', i]], () => ['Accept', 'text/html', 'Cookie', 'hunter2'], new Set());
  assert.deepEqual([at(1), display(at(3), new Set()), display(at(-1), new Set())], ['text/html', '•••', '•••']);
});

test('recorded values are cut to limits', () => {
  const recorder = () => new Recorder(new Set(['iban2']));
  const long = recorder().value('x'.repeat(2000));
  assert.deepEqual([long.value.length, long.size], [500, 2000]);
  const list = recorder().value(Array.from({ length: 900 }, (_, i) => i));
  assert.deepEqual([list.items.length, list.size], [50, 900]);
  const deep = recorder().value({ a: { b: { c: { d: 1 } } } });
  assert.deepEqual(deep.fields.a.fields.b.fields.c, { type: 'Object', skipped: 'depth' });
  const self = { iban2: 'DE1', when: new Date(0), fn() {}, buf: Buffer.from([1, 2]), err: new TypeError('no') };
  self.self = self;
  const f = recorder().value(self).fields;
  assert.equal(f.iban2.skipped, 'redacted');
  assert.deepEqual(f.when, { type: 'Date', value: '1970-01-01T00:00:00.000Z' });
  assert.deepEqual(f.fn, { type: 'function', value: 'fn' });
  assert.deepEqual([f.buf.type, f.buf.size, f.buf.items[1].value], ['Buffer', 2, '2']);
  assert.equal(f.err.fields.message.value, 'no');
  assert.ok(JSON.stringify(recorder().value(Array.from({ length: 50 }, () => Array.from({ length: 50 }, () => ({ a: 'x'.repeat(400) }))))).length < 1_000_000);
});
