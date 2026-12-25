import { describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { exportTest, importCurl, importFrom, importHar, importMonitor, importOpenApi, importPostman, importOpsvorn, parseCurl, schemaExample, shellWords, siteOf } from '../src/loadtest/importers';
import { configErrors, type FlowStep, type GroupStep, type HttpStep, type LoadTest } from '../src/shared/loadtest';

type Json = Record<string, any>;

const http = (steps: FlowStep[]): HttpStep[] => steps.flatMap((s) => (s.kind === 'http' ? [s] : s.kind === 'group' ? http(s.steps) : []));

describe('curl', () => {
  it('splits shell words like a shell does', () => {
    expect(shellWords(`curl 'a b' "c \\"d\\" \\$x" $'e\\nf\\x41' g\\ h \\\n  -i`)).toEqual(['curl', 'a b', 'c "d" $x', 'e\nfA', 'g h', '-i']);
  });

  it('reads a browser "Copy as cURL" command', () => {
    const { step, insecure, warnings } = parseCurl(
      `curl 'https://shop.test/api/cart?x=1' \\
  -H 'accept: application/json' \\
  -H 'content-type: application/json' \\
  -H 'sec-ch-ua: "Chromium"' \\
  -b 'session=abc' \\
  --data-raw '{"sku":"A1","qty":2}' \\
  --compressed`,
    );
    expect(step).toMatchObject({ method: 'POST', url: 'https://shop.test/api/cart?x=1', bodyType: 'json', body: '{\n  "sku": "A1",\n  "qty": 2\n}' });
    expect(step.headers).toEqual([
      { name: 'accept', value: 'application/json' },
      { name: 'Cookie', value: 'session=abc' },
    ]);
    expect(insecure).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('handles short flags, -G, basic auth, forms and files', () => {
    expect(parseCurl(`curl -sSLk -XPUT -u ada:pw -m 2.5 shop.test/items/1`)).toMatchObject({
      insecure: true,
      step: { method: 'PUT', url: 'http://shop.test/items/1', followRedirects: true, timeoutMs: 2500, headers: [{ name: 'Authorization', value: `Basic ${Buffer.from('ada:pw').toString('base64')}` }] },
    });
    expect(parseCurl(`curl -G -d q=shoes --data-urlencode 'size=4 1/2' https://shop.test/search`).step).toMatchObject({ method: 'GET', url: 'https://shop.test/search?q=shoes&size=4%201%2F2' });
    expect(parseCurl(`curl https://shop.test/login --data 'user=ada&note=two+words'`).step).toMatchObject({
      method: 'POST',
      bodyType: 'form',
      form: [
        { name: 'user', value: 'ada' },
        { name: 'note', value: 'two words' },
      ],
    });
    expect(parseCurl(`curl -y -d @body.json https://shop.test/x`).warnings).toEqual(['Ignored the curl option -y', 'The body refers to a file (@body.json); paste its content into the step']);
    expect(() => parseCurl('wget https://shop.test')).toThrow('Not a curl command');
    expect(() => parseCurl('curl -s')).toThrow('no URL');
  });

  it('imports several commands and factors out the common base URL', () => {
    const r = importCurl(
      [
        `$ curl https://shop.test/api/products`,
        `curl -X POST https://shop.test/api/cart --json '{"sku":"A1"}'`,
        `curl https://cdn.test/logo.png -y`,
        `this line belongs to the previous command`,
        `curl -s`,
      ].join('\n'),
    );
    expect(r).toMatchObject({ name: 'shop.test (curl)', steps: 3, tags: ['imported'], config: { baseUrl: 'https://shop.test' } });
    expect(http(r.config.scenarios[0]!.flow).map((s) => [s.method, s.url])).toEqual([
      ['GET', '/api/products'],
      ['POST', '/api/cart'],
      ['GET', 'https://cdn.test/logo.png'],
    ]);
    expect(http(r.config.scenarios[0]!.flow)[1]!.headers).toEqual([{ name: 'Accept', value: 'application/json' }]);
    expect(r.warnings).toEqual(['Command 3: Ignored the curl option -y', 'Command 4 was skipped: The curl command has no URL']);
    expect(configErrors(r.config)).toEqual([]);
    expect(() => importCurl('GET /x')).toThrow('Paste one or more curl commands');
  });
});

describe('HAR recordings', () => {
  const har = {
    log: {
      pages: [
        { id: 'page_1', title: 'https://shop.test/' },
        { id: 'page_2', title: 'Cart' },
      ],
      entries: [
        {
          pageref: 'page_1',
          startedDateTime: '2025-01-01T00:00:00.000Z',
          time: 100,
          request: { method: 'GET', url: 'https://shop.test/', headers: [{ name: 'Cookie', value: 'a=b' }, { name: 'accept', value: 'text/html' }, { name: ':authority', value: 'shop.test' }] },
          response: { status: 200, content: { mimeType: 'text/html' } },
        },
        { pageref: 'page_1', startedDateTime: '2025-01-01T00:00:00.200Z', time: 50, request: { method: 'GET', url: 'https://shop.test/app.js' }, response: { status: 200, content: { mimeType: 'application/javascript' } } },
        { pageref: 'page_1', startedDateTime: '2025-01-01T00:00:00.300Z', time: 50, request: { method: 'GET', url: 'https://cdn.test/logo.png' }, response: { status: 200, content: { mimeType: 'image/png' } } },
        // Recorded out of order: the importer sorts by start time.
        { pageref: 'page_1', startedDateTime: '2025-01-01T00:00:00.150Z', time: 100, request: { method: 'GET', url: 'https://shop.test/api/products?limit=20' }, response: { status: 200 } },
        {
          pageref: 'page_2',
          startedDateTime: '2025-01-01T00:00:03.250Z',
          time: 80,
          request: {
            method: 'POST',
            url: 'https://shop.test/api/cart',
            headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
            postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'sku', value: 'A 1' }, { name: 'qty', value: '2' }] },
          },
          response: { status: 201 },
        },
        { pageref: 'page_2', startedDateTime: '2025-01-01T00:00:03.400Z', time: 20, request: { method: 'GET', url: 'https://shop.test/api/missing' }, response: { status: 404 } },
        { startedDateTime: '2025-01-01T00:00:03.500Z', request: { method: 'GET', url: 'wss://shop.test/socket' }, response: { status: 101 } },
      ],
    },
  };

  it('keeps the page requests, groups them by page and turns pauses into think time', () => {
    const r = importHar(JSON.stringify(har));
    expect(r).toMatchObject({ name: 'shop.test (recording)', steps: 4, config: { baseUrl: 'https://shop.test' } });
    expect(r.description).toContain('4 requests on 2 pages');
    const flow = r.config.scenarios[0]!.flow as GroupStep[];
    expect(flow.map((g) => [g.kind, g.name, g.steps.length])).toEqual([
      ['group', 'Page /', 2],
      ['group', 'Page Cart', 2],
    ]);
    const [home, products, cart, missing] = http(flow);
    expect(home).toMatchObject({ method: 'GET', url: '/', headers: [{ name: 'accept', value: 'text/html' }], checks: [{ source: 'status', operator: 'eq', target: 200 }] });
    expect(home!.think).toBeUndefined();
    expect(products).toMatchObject({ url: '/api/products?limit=20', think: { min: 3 } });
    expect(cart).toMatchObject({
      method: 'POST',
      bodyType: 'form',
      form: [
        { name: 'sku', value: 'A 1' },
        { name: 'qty', value: '2' },
      ],
      checks: [{ target: 201 }],
    });
    expect(cart!.headers).toBeUndefined();
    expect(missing).toMatchObject({ expectedStatus: '404' });
    expect(missing!.checks).toBeUndefined();
    expect(r.warnings).toEqual([
      'Dropped 2 static assets and non-HTTP requests (images, scripts, styles, fonts)',
      'Cookie headers were dropped: each VU keeps its own cookie jar, so log in as part of the flow',
    ]);
    expect(configErrors(r.config)).toEqual([]);
  });

  it('can keep static assets, and refuses files without page requests', () => {
    const r = importHar(har, { keepStatic: true });
    expect(r.steps).toBe(6);
    expect(http(r.config.scenarios[0]!.flow).map((s) => s.url)).toContain('https://cdn.test/logo.png');
    expect(() => importHar('nope')).toThrow('not valid JSON');
    expect(() => importHar({ log: { entries: [] } })).toThrow('no HTTP requests');
    expect(() => importHar({ log: { entries: [har.log.entries[1]] } })).toThrow('Every request in the HAR file is a static asset');
  });

  it('flattens a recording of a single page', () => {
    const r = importHar({ log: { pages: har.log.pages, entries: [har.log.entries[0], har.log.entries[3]] } });
    expect(r.config.scenarios[0]!.flow.map((s) => s.kind)).toEqual(['http', 'http']);
  });

  it('drops requests to other sites but keeps the pages’ own subdomains', () => {
    const entry = (url: string, ms: number, type: string) => ({ startedDateTime: new Date(Date.UTC(2025, 0, 1) + ms).toISOString(), request: { method: 'GET', url }, response: { status: 200 }, _resourceType: type });
    const recording = {
      log: {
        entries: [
          entry('https://www.shop.test/', 0, 'document'),
          entry('https://api.shop.test/cart', 10, 'fetch'),
          entry('https://www.google-analytics.com/g/collect?v=2', 20, 'fetch'),
          entry('https://api.segment.io/v1/t', 30, 'xhr'),
          entry('https://api.segment.io/v1/p', 40, 'xhr'),
        ],
      },
    };
    const r = importHar(recording);
    expect(http(r.config.scenarios[0]!.flow).map((s) => new URL(s.url, r.config.baseUrl || undefined).host)).toEqual(['www.shop.test', 'api.shop.test']);
    expect(r.warnings).toEqual(['Dropped 3 requests to third-party hosts (www.google-analytics.com, api.segment.io)']);
    expect(importHar(recording, { keepStatic: true }).steps).toBe(5);
    expect([siteOf('a.shop.co.uk'), siteOf('api.x.io'), siteOf('127.0.0.1')]).toEqual(['shop.co.uk', 'x.io', '127.0.0.1']);
  });
});

describe('OpenAPI', () => {
  const spec: Json = {
    openapi: '3.0.3',
    info: { title: 'Shop API', description: 'The shop' },
    servers: [{ url: 'https://{env}.shop.test/v1/', variables: { env: { default: 'staging' } } }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Item: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid', readOnly: true },
            sku: { type: 'string', example: 'A1' },
            qty: { type: 'integer', minimum: 1 },
            email: { type: 'string', format: 'email' },
            tags: { type: 'array', items: { type: 'string' } },
            kind: { type: 'string', enum: ['book', 'toy'] },
            meta: { allOf: [{ type: 'object', properties: { a: { type: 'boolean' } } }, { type: 'object', properties: { b: { type: 'number' } } }] },
          },
        },
      },
      parameters: { Limit: { name: 'limit', in: 'query', required: true, schema: { type: 'integer', default: 20 } } },
    },
    paths: {
      '/products': {
        get: { summary: 'List products', tags: ['catalog'], parameters: [{ $ref: '#/components/parameters/Limit' }, { name: 'q', in: 'query', schema: { type: 'string' } }], responses: { '200': {} } },
      },
      '/products/{product-id}': {
        parameters: [{ name: 'product-id', in: 'path', required: true, example: 'p-42' }],
        get: { operationId: 'getProduct', responses: { '200': {}, '404': {} } },
        delete: { deprecated: true, responses: { '204': {} } },
      },
      '/cart/items': {
        post: {
          summary: 'Add to cart',
          parameters: [{ name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } },
          responses: { '201': {} },
        },
      },
      '/upload': { put: { summary: 'Upload', requestBody: { content: { 'application/octet-stream': {} } }, responses: { '2XX': {} } } },
    },
  };

  it('builds example requests for every operation but deprecated ones', () => {
    const r = importOpenApi(JSON.stringify(spec));
    expect(r).toMatchObject({ name: 'Shop API (OpenAPI)', description: 'The shop', tags: ['imported', 'openapi'], steps: 4, config: { baseUrl: 'https://staging.shop.test/v1', variables: { product_id: 'p-42' } } });
    expect(r.operations!.map((o) => o.id)).toEqual(['GET /products', 'GET /products/{product-id}', 'DELETE /products/{product-id}', 'POST /cart/items', 'PUT /upload']);
    expect(r.operations![0]).toMatchObject({ summary: 'List products', tag: 'catalog' });
    const [list, get, add, upload] = http(r.config.scenarios[0]!.flow);
    const auth = { name: 'Authorization', value: 'Bearer {{secrets.TOKEN}}' };
    expect(list).toMatchObject({ name: 'List products', url: '/products', query: [{ name: 'limit', value: '20' }], checks: [{ target: 200 }], headers: [auth] });
    expect(get).toMatchObject({ name: 'getProduct', method: 'GET', url: '/products/{{product_id}}' });
    expect(add).toMatchObject({ method: 'POST', bodyType: 'json', headers: [{ name: 'X-Request-Id', value: '{{$uuid}}' }, auth] });
    expect(JSON.parse(add!.body!)).toEqual({ sku: 'A1', qty: 1, email: 'loadtest+{{$vu}}@example.com', tags: ['tags'], kind: 'book', meta: { a: true, b: 1.5 } });
    expect(upload!.checks).toBeUndefined();
    expect(r.warnings).toEqual(['PUT /upload: request bodies of type application/octet-stream are left empty', 'The API uses bearer tokens: add a secret named TOKEN']);
    expect(configErrors(r.config)).toEqual([]);
  });

  it('imports only the picked operations', () => {
    const r = importFrom('openapi', JSON.stringify(spec), { operations: ['DELETE /products/{product-id}'] });
    expect(http(r.config.scenarios[0]!.flow).map((s) => `${s.method} ${s.url}`)).toEqual(['DELETE /products/{{product_id}}']);
    expect(() => importOpenApi(spec, { operations: ['GET /nope'] })).toThrow('None of the picked operations');
  });

  it('prefixes paths with a relative server URL and refuses other formats', () => {
    const r = importOpenApi({ openapi: '3.1.0', info: { title: 'Rel' }, servers: [{ url: '/api' }], paths: { '/a': { get: {} } } });
    expect(r.config.baseUrl).toBe('');
    expect(http(r.config.scenarios[0]!.flow)[0]!.url).toBe('/api/a');
    expect(r.warnings[0]).toContain('relative');
    expect(() => importOpenApi({ swagger: '2.0' })).toThrow('OpenAPI 2.0 is not supported');
    expect(() => importOpenApi({ openapi: '3.0.0', paths: {} })).toThrow('no operations');
  });

  it('reads YAML specs too', () => {
    const fromYaml = importOpenApi(stringifyYaml(spec));
    expect(fromYaml.operations).toEqual(importOpenApi(spec).operations);
    expect(http(fromYaml.config.scenarios[0]!.flow).map((s) => `${s.method} ${s.url}`)).toEqual(['GET /products', 'GET /products/{{product_id}}', 'POST /cart/items', 'PUT /upload']);
    expect(() => importOpenApi('openapi: [3.0.0')).toThrow('neither JSON nor valid YAML');
    expect(() => importOpenApi('just some notes')).toThrow('not an OpenAPI 3 spec');
  });

  it('makes example values from schemas', () => {
    const doc = { components: { schemas: { Pet: { type: 'object', properties: { born: { type: 'string', format: 'date-time' }, owner: { $ref: '#/components/schemas/Pet' } } } } } };
    const pet = schemaExample(doc, { $ref: '#/components/schemas/Pet' }) as Json;
    expect(pet.born).toBe('{{$isoTimestamp}}');
    // Self-references stop instead of recursing forever.
    let depth = 0;
    for (let p = pet; p && typeof p === 'object'; p = p.owner) depth++;
    expect(depth).toBeLessThan(10);
    expect(schemaExample({}, { oneOf: [{ type: 'integer' }, { type: 'string' }] })).toBe(1);
    expect(schemaExample({}, { type: ['null', 'boolean'] })).toBe(true);
  });
});

describe('Postman collections', () => {
  const collection = {
    info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    variable: [
      { key: 'baseUrl', value: 'https://shop.test/' },
      { key: 'sku', value: 'A1' },
      { key: 'off', value: 'x', disabled: true },
    ],
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] },
    item: [
      {
        name: 'Browse',
        item: [
          { name: 'List', request: { method: 'GET', url: { raw: '{{baseUrl}}/products?limit=20' } }, event: [{ listen: 'test', script: { exec: ['pm.test()'] } }] },
          {
            name: 'Search',
            request: {
              method: 'GET',
              url: '{{baseUrl}}/search?id={{$guid}}&c={{$randomColor}}',
              header: [
                { key: 'Accept', value: 'application/json' },
                { key: 'X-Off', value: '1', disabled: true },
              ],
            },
          },
        ],
      },
      {
        name: 'Add',
        request: {
          method: 'POST',
          url: '{{baseUrl}}/cart',
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: { mode: 'raw', raw: '{"sku":"{{sku}}"}' },
          auth: { type: 'basic', basic: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'pw' }] },
        },
      },
      { name: 'Login', request: { method: 'POST', url: '{{baseUrl}}/login', body: { mode: 'urlencoded', urlencoded: [{ key: 'user', value: 'ada' }, { key: 'x', value: '1', disabled: true }] } } },
      { name: 'Upload', request: { method: 'POST', url: '{{baseUrl}}/upload', body: { mode: 'formdata', formdata: [{ key: 'file', type: 'file', src: 'a.png' }, { key: 'note', value: 'hi', type: 'text' }] } } },
      { name: 'Me', request: { method: 'POST', url: '{{baseUrl}}/graphql', body: { mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{"a":1}' } } } },
    ],
  };

  it('converts folders, auth, bodies and variables', () => {
    const r = importPostman(JSON.stringify(collection));
    expect(r).toMatchObject({ name: 'Shop', steps: 6, tags: ['imported', 'postman'], config: { baseUrl: 'https://shop.test', variables: { sku: 'A1' } } });
    const flow = r.config.scenarios[0]!.flow;
    expect(flow.map((s) => s.name)).toEqual(['Browse', 'Add', 'Login', 'Upload', 'Me']);
    const [list, search, add, login, upload, me] = http(flow);
    const bearer = { name: 'Authorization', value: 'Bearer {{token}}' };
    expect(list).toMatchObject({ url: '/products?limit=20', headers: [bearer] });
    expect(search).toMatchObject({ url: '/search?id={{$uuid}}&c={{$randomColor}}', headers: [{ name: 'Accept', value: 'application/json' }, bearer] });
    expect(add).toMatchObject({ bodyType: 'json', body: '{\n  "sku": "{{sku}}"\n}', headers: [{ name: 'Authorization', value: `Basic ${Buffer.from('ada:pw').toString('base64')}` }] });
    expect(login).toMatchObject({ bodyType: 'form', form: [{ name: 'user', value: 'ada' }] });
    expect(upload).toMatchObject({ form: [{ name: 'note', value: 'hi' }] });
    expect(JSON.parse(me!.body!)).toEqual({ query: '{ me { id } }', variables: { a: 1 } });
    expect(r.warnings).toEqual([
      "Postman's $randomColor has no equivalent; replace it in the steps",
      'File upload fields were dropped (multipart uploads are not supported)',
      '1 request has Postman test or pre-request scripts; add checks and extractions to the steps instead',
    ]);
    expect(configErrors(r.config)).toEqual([]);
  });

  it('refuses what is not a v2 collection', () => {
    expect(() => importPostman('{')).toThrow('not valid JSON');
    expect(() => importPostman({})).toThrow('no "item" list');
    expect(() => importPostman({ info: { schema: 'https://schema.getpostman.com/json/collection/v1.0.0/collection.json' }, item: [] })).toThrow('v2.1');
    expect(() => importPostman({ item: [{ name: 'Empty folder', item: [] }] })).toThrow('no requests');
  });
});

describe('monitors', () => {
  it('turns an API monitor into a flow with its checks and extractions', () => {
    const r = importMonitor({
      name: 'Checkout journey',
      type: 'api',
      timeoutMs: 5000,
      tags: ['checkout'],
      config: {
        variables: { sku: 'A1', qty: 2 },
        steps: [
          {
            name: 'Login',
            method: 'post',
            url: 'https://shop.test/login',
            headers: { 'Content-Type': 'application/json' },
            body: '{"user":"ada"}',
            assertions: [{ source: 'status', operator: 'eq', target: 200 }],
            extract: [
              { name: 'token', source: 'json', path: '$.token' },
              { name: 'csrf', source: 'body_regex', path: 'csrf=(\\w+)' },
              { name: 'odd', source: 'cookie' },
            ],
            ignoreTls: true,
          },
          { name: 'Cart', method: 'GET', url: 'https://shop.test/cart', headers: { Authorization: 'Bearer {{token}}' }, followRedirects: false },
        ],
      },
    });
    expect(r).toMatchObject({ name: 'Checkout journey (load)', steps: 2, tags: ['imported', 'monitor', 'checkout'], config: { baseUrl: 'https://shop.test', variables: { sku: 'A1', qty: '2' }, options: { insecureTls: true } } });
    const [login, cart] = http(r.config.scenarios[0]!.flow);
    expect(login).toMatchObject({ method: 'POST', url: '/login', bodyType: 'json', timeoutMs: 5000, checks: [{ source: 'status', target: 200 }] });
    expect(login!.headers).toBeUndefined();
    expect(login!.extract).toEqual([
      { name: 'token', source: 'json', path: '$.token' },
      { name: 'csrf', source: 'regex', path: 'csrf=(\\w+)' },
    ]);
    expect(cart).toMatchObject({ followRedirects: false, headers: [{ name: 'Authorization', value: 'Bearer {{token}}' }] });
  });

  it('turns an HTTP monitor into one request with its keyword check', () => {
    const r = importMonitor({ name: 'Home', type: 'http', config: { url: 'https://shop.test/', keyword: 'Sold out', invertKeyword: true, expectedStatus: '200-299' } });
    expect(http(r.config.scenarios[0]!.flow)[0]).toMatchObject({ url: '/', expectedStatus: '200-299', checks: [{ source: 'body', operator: 'not_contains', target: 'Sold out' }] });
    expect(() => importMonitor({ name: 'Ping', type: 'tcp', config: { host: 'shop.test' } })).toThrow('Only API and HTTP monitors');
  });
});

describe('Opsvorn export files', () => {
  it('round-trips a test without secret values or channels, its schedule and paging switched off', () => {
    const test: LoadTest = {
      id: 't1',
      name: 'Checkout',
      description: 'Peak traffic',
      tags: ['checkout'],
      kind: 'flow',
      serviceId: 's1',
      apmService: 'checkout',
      config: importCurl('curl https://shop.test/api/products').config,
      secrets: { TOKEN: '••••••••', API_KEY: '••••••••' },
      locations: ['lab'],
      schedule: { enabled: true, cron: '0 3 * * *', timezone: 'UTC' },
      notify: { channelIds: ['c1'], on: 'always', page: true },
      baselineRunId: null,
      nextRunAt: null,
      createdBy: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
    };
    const doc = exportTest(test);
    expect(doc).toMatchObject({ format: 'opsvorn-load-test', version: 1, test: { secrets: ['TOKEN', 'API_KEY'], notify: { channelIds: [], on: 'always', page: true } } });
    expect(JSON.stringify(doc)).not.toContain('••');
    const back = importOpsvorn(JSON.stringify(doc));
    expect(back).toMatchObject({ name: 'Checkout', description: 'Peak traffic', tags: ['checkout'], kind: 'flow', apmService: 'checkout', locations: ['lab'], steps: 1, secretNames: ['TOKEN', 'API_KEY'] });
    expect(back.config).toEqual(test.config);
    expect(importOpsvorn({ ...doc, format: 'opsvorn-load-test' })).toEqual(back);
    expect(back).toMatchObject({ schedule: { enabled: false, cron: '0 3 * * *' }, notify: { channelIds: [], on: 'always', page: false } });
    expect(back.warnings).toEqual(['Set the secret values again: TOKEN, API_KEY', 'The schedule was imported switched off', 'Paging was imported switched off']);
  });

  it('accepts a bare config document and refuses anything else', () => {
    const config = importCurl('curl https://shop.test/').config;
    expect(importOpsvorn({ name: 'Bare', config })).toMatchObject({ name: 'Bare', steps: 1, warnings: [] });
    expect(() => importOpsvorn('{')).toThrow('not valid JSON');
    expect(() => importOpsvorn({ hello: 'world' })).toThrow('not an exported Opsvorn load test');
  });
});
