// A local stand-in for cloud provider APIs (Google, Azure): records every request and answers
// from a handler. Unknown routes answer 404 naming the route, so a failing poll says what it asked.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeRequest {
  method: string;
  /** Decoded path ("/v1/projects/-/serviceAccounts/a@b.iam.gserviceaccount.com:generateAccessToken"). */
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  /** Plain-text body instead of JSON. */
  text?: string;
  headers?: Record<string, string>;
}

export interface FakeCloud {
  base: string;
  requests: FakeRequest[];
  /** Requests whose path matches. */
  calls(path: string | RegExp): FakeRequest[];
  close(): Promise<void>;
}

export async function fakeCloud(handler: (req: FakeRequest) => FakeReply | undefined | Promise<FakeReply | undefined>): Promise<FakeCloud> {
  const requests: FakeRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const r: FakeRequest = { method: req.method ?? 'GET', path: decodeURIComponent(url.pathname), query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(r);
      Promise.resolve()
        .then(() => handler(r))
        // A failing assertion inside the handler becomes a 418 (not 5xx, which clients retry).
        .catch((err: unknown) => ({ status: 418, json: { error: { code: 418, message: `fake: ${String(err)}` } } }) as FakeReply)
        .then((reply) => {
          const out = reply ?? { status: 404, json: { error: { code: 404, message: `fake: no route for ${r.method} ${r.path}` } } };
          const text = out.text !== undefined;
          res.writeHead(out.status ?? 200, { 'content-type': text ? 'text/plain' : 'application/json', ...out.headers });
          res.end(text ? out.text : JSON.stringify(out.json ?? {}));
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    calls: (path) => requests.filter((r) => (typeof path === 'string' ? r.path === path : path.test(r.path))),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
