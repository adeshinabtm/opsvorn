import { describe, expect, it } from 'vitest';
import { sampleMessage } from '../src/notify/channels/samples';
import { applyTemplates, renderTemplate, TEMPLATE_MAX_LENGTH, TemplateError, templateError, templateVars } from '../src/notify/channels/templates';

const vars = {
  title: '[CRITICAL] Checkout down',
  severity: 'critical',
  state: 'triggered',
  count: 7,
  muted: false,
  team: 'sre',
  list: ['a', 'b', 'c'],
  empty: [],
  fields: { Service: 'Checkout', 'Response time': '2.4s' },
  items: [{ name: 'api' }, { name: 'db' }],
  now: '2026-12-11T10:05:09.000Z',
};
const r = (src: string, v: Record<string, unknown> = vars) => renderTemplate(src, v);

describe('template rendering', () => {
  it('resolves variables, nested and bracketed paths, and renders missing values as empty', () => {
    expect(r('{{title}} | {{fields.Service}} | {{fields.[Response time]}}')).toBe('[CRITICAL] Checkout down | Checkout | 2.4s');
    expect(r('[{{nope}}][{{fields.nope.deeper}}][{{title.length}}]')).toBe(`[][][${vars.title.length}]`);
    expect(r('{{count}} {{muted}} {{list}}')).toBe('7 false a, b, c');
  });

  it('supports if / else if / else, unless, and subexpressions', () => {
    const tpl = '{{#if a}}A{{else if b}}B{{else}}C{{/if}}';
    expect(r(tpl, { a: true, b: true })).toBe('A');
    expect(r(tpl, { a: false, b: 'yes' })).toBe('B');
    expect(r(tpl, { a: 0, b: '' })).toBe('C');
    expect(r('{{#if x}}y{{/if}}{{#if z}}y{{/if}}{{#if e}}y{{/if}}', { x: '0', z: 'false', e: [] })).toBe('');
    expect(r('{{#unless muted}}page{{else}}quiet{{/unless}}')).toBe('page');
    expect(r('{{#if (eq severity "critical")}}crit{{/if}}{{#if (ne state "resolved")}}!{{/if}}')).toBe('crit!');
    expect(r('{{#if (and (gt count 5) (not muted) (or false team))}}yes{{/if}}{{#if (lt count 5)}}no{{/if}}')).toBe('yes');
  });

  it('loops over lists and objects with @index, @key, @first, @last, this, ../ and @root', () => {
    expect(r('{{#each list}}{{#if @first}}[{{/if}}{{@index}}:{{this}}{{#unless @last}},{{/unless}}{{#if @last}}]{{/if}}{{/each}}')).toBe('[0:a,1:b,2:c]');
    expect(r('{{#each fields}}{{@key}}={{.}};{{/each}}')).toBe('Service=Checkout;Response time=2.4s;');
    expect(r('{{#each items}}{{name}}@{{../team}}/{{@root.team}}/{{team}} {{/each}}')).toBe('api@sre/sre/sre db@sre/sre/sre ');
    expect(r('{{#each empty}}x{{else}}none{{/each}}|{{#each missing}}x{{else}}none{{/each}}')).toBe('none|none');
    expect(r('{{#each list}}x{{/each}}', { list: Array.from({ length: 1500 }, (_, i) => i) })).toBe('x'.repeat(1000));
  });

  it('formats with helpers', () => {
    expect(r('{{upper severity}} {{lower "ABC"}} [{{trim "  x  "}}]')).toBe('CRITICAL abc [x]');
    expect(r('{{truncate title 9}}')).toBe('[CRITICA…');
    expect(r('{{date now "YYYY-MM-DD HH:mm"}} | {{date now}} | {{date now "unix"}} | {{date now "iso"}}')).toBe(
      `2026-12-11 10:05 | 2026-12-11 10:05:09 UTC | ${Date.parse(vars.now) / 1000} | ${vars.now}`,
    );
    expect(r('{{json fields}}')).toBe('{"Service":"Checkout","Response time":"2.4s"}');
    expect(r('{{default region "global"}} {{default team "x"}}')).toBe('global sre');
    expect(r('{{urlencode "a b&c"}} {{replace title "[" "("}} {{join list " | "}} {{len list}} {{len fields}}')).toBe(
      'a%20b%26c (CRITICAL] Checkout down a | b | c 3 2',
    );
    expect(r('{{lookup fields "Response time"}} {{lookup fields key}}', { ...vars, key: 'Service' })).toBe('2.4s Checkout');
  });

  it('escapes values for the target format while {{{ }}} inserts raw', () => {
    const v = { v: `<i>&"'` };
    expect(renderTemplate('<b>{{v}}</b>{{{v}}}', v, 'html')).toBe(`<b>&lt;i&gt;&amp;&quot;&#39;</b><i>&"'`);
    expect(renderTemplate('<x>{{v}}</x>', v, 'xml')).toBe('<x>&lt;i&gt;&amp;&quot;&apos;</x>');
    expect(renderTemplate('{{v}}', v, 'none')).toBe(`<i>&"'`);
    expect(renderTemplate('https://x.test/?q={{v}}&raw={{{v}}}', { v: 'a b&c=d' }, 'url')).toBe('https://x.test/?q=a%20b%26c%3Dd&raw=a b&c=d');

    const tricky = 'line1\n"quoted" \\ back\u2028tab\t';
    const out = renderTemplate('{"text": "{{v}}", "fields": {{json fields}}, "n": {{count}}}', { v: tricky, fields: vars.fields, count: 3 }, 'json');
    expect(JSON.parse(out)).toEqual({ text: tricky, fields: vars.fields, n: 3 });
    // An attempt to break out of the JSON string stays inside it.
    const evil = renderTemplate('{"a": "{{v}}"}', { v: '", "admin": true, "x": "' }, 'json');
    expect(JSON.parse(evil)).toEqual({ a: '", "admin": true, "x": "' });
  });

  it('honours comments and whitespace control', () => {
    expect(r('a{{! hidden }}b{{!-- {{also}} hidden --}}c')).toBe('abc');
    expect(r('a  \n {{~team~}} \n  b')).toBe('asreb');
    expect(r('{{#each list~}}\n  {{this}}\n{{~/each}}')).toBe('abc');
  });

  it('never exposes prototypes, inherited properties or globals', () => {
    const inherited = Object.create({ secret: 'inherited' }) as Record<string, unknown>;
    inherited.own = 'own';
    expect(r('[{{constructor}}][{{__proto__}}][{{title.constructor.name}}][{{fields.__proto__}}][{{lookup fields "constructor"}}]')).toBe('[][][][][]');
    expect(r('[{{secret}}][{{own}}][{{process.env.HOME}}][{{toString}}]', inherited)).toBe('[][own][][]');
    const polluted = JSON.parse('{"__proto__": {"x": 1}, "ok": "y"}') as Record<string, unknown>;
    expect(r('{{#each obj}}{{@key}};{{/each}}', { obj: polluted })).toBe('ok;');
    expect(r('{{#each list}}{{constructor}}{{/each}}')).toBe('');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('reports syntax errors with templateError and throws TemplateError when rendering', () => {
    expect(templateError('{{title}} {{#if resolved}}ok{{/if}}')).toBeNull();
    expect(templateError('{{#if x}}open')).toMatch(/Missing \{\{\/if\}\}/);
    expect(templateError('{{#each x}}open')).toMatch(/Missing \{\{\/each\}\}/);
    expect(templateError('hello {{title')).toMatch(/Unclosed "\{\{" at 6/);
    expect(templateError('{{{title}}')).toMatch(/Unclosed "\{\{\{"/);
    expect(templateError('{{!-- never closed')).toMatch(/Unclosed comment/);
    expect(templateError('{{/if}}')).toMatch(/Unexpected/);
    expect(templateError('{{#if a}}x{{/unless}}')).toMatch(/Unexpected|Missing/);
    expect(templateError('{{shout title}}')).toBe('Unknown helper "shout" at 0');
    expect(templateError('{{#with fields}}{{/with}}')).toMatch(/Unknown block "#with"/);
    expect(templateError('{{eq "a}}')).toMatch(/Unclosed string/);
    expect(templateError('{{not (eq a b}}')).toMatch(/Unbalanced parentheses/);
    expect(() => renderTemplate('{{#if x}}', {})).toThrow(TemplateError);
  });

  it('bounds template size, output size, nesting and work', () => {
    expect(() => renderTemplate('x'.repeat(TEMPLATE_MAX_LENGTH + 1), {})).toThrow(/longer than 20000 characters/);
    expect(() => renderTemplate('x'.repeat(TEMPLATE_MAX_LENGTH), {})).not.toThrow();

    const big = { list: Array.from({ length: 1000 }, () => 'x'.repeat(100)) };
    expect(() => renderTemplate('{{#each list}}{{this}}{{/each}}', big)).toThrow(/output is larger than 64 KB/);
    expect(renderTemplate('{{truncate s 99999999}}', { s: 'y'.repeat(70_000) })).toHaveLength(64 * 1024);

    const nest = (n: number) => '{{#if a}}'.repeat(n) + 'deep' + '{{/if}}'.repeat(n);
    expect(r(nest(10), { a: true })).toBe('deep');
    expect(() => r(nest(11), { a: true })).toThrow(/nest deeper than 10/);
    const sub = (n: number) => `{{${'not ('.repeat(n)}x${')'.repeat(n)}}}`;
    expect(r(sub(9), { x: true })).toBe('false');
    expect(() => r(sub(11), { x: true })).toThrow(/nest too deeply/);

    const wide = { a: Array.from({ length: 1000 }, (_, i) => i) };
    expect(() => renderTemplate('{{#each a}}{{#each @root.a}}{{nothing}}{{/each}}{{/each}}', wide)).toThrow(/too much work/);
  });
});

describe('message templates', () => {
  const now = new Date('2026-12-11T10:00:00Z');
  const env = { baseUrl: 'https://opsvorn.example.com', now };
  const triggered = sampleMessage('triggered', env.baseUrl, now);
  const resolved = sampleMessage('resolved', env.baseUrl, now);

  it('exposes message variables and state flags', () => {
    const t = templateVars(triggered, env);
    expect(t).toMatchObject({ severity: 'critical', state: 'triggered', alertId: 1287, triggered: true, resolved: false, test: false, notice: false, emoji: '🔴' });
    expect(t.dedupKey).toBe('monitor:00000000-0000-4000-8000-0000000000a1');
    expect((t.fields as Record<string, string>).Service).toBe('Checkout');
    expect(t.now).toBe(now.toISOString());
    expect(templateVars(resolved, env)).toMatchObject({ state: 'resolved', resolved: true, triggered: false });
    expect(templateVars(sampleMessage('notice', env.baseUrl, now), env)).toMatchObject({ notice: true, alertId: null });
    expect(templateVars(sampleMessage('test', env.baseUrl, now), env)).toMatchObject({ test: true });
  });

  it('applies title and body templates and leaves untemplated messages alone', () => {
    expect(applyTemplates({}, triggered, env)).toBe(triggered);
    expect(applyTemplates({ titleTemplate: '  ', bodyTemplate: '' }, triggered, env)).toBe(triggered);

    const out = applyTemplates(
      {
        titleTemplate: '{{emoji}} {{upper severity}} {{fields.Service}}',
        bodyTemplate: '{{#if resolved}}Fixed{{else}}Broken since {{date now "HH:mm"}}{{/if}}\n{{#each fieldList}}{{name}}={{value}};{{/each}}',
      },
      triggered,
      env,
    );
    expect(out.title).toBe('🔴 CRITICAL Checkout');
    expect(out.text).toMatch(/^Broken since 10:00\nService=Checkout;Severity=critical;/);
    expect(out.shortText).toBe(out.text.slice(0, 640));
    expect(out.fields).toEqual([]);
    expect(out.url).toBe(triggered.url);
    expect(out.alertId).toBe(1287);
    expect(triggered.title).not.toBe(out.title);

    expect(applyTemplates({ titleTemplate: '{{#if notice}}x{{/if}}' }, triggered, env).title).toBe(triggered.title);
    expect(applyTemplates({ bodyTemplate: '{{#if resolved}}Fixed by Ada{{/if}}' }, resolved, env).text).toBe('Fixed by Ada');
  });
});
