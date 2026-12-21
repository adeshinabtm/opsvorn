'use strict';

// Child process used by the exporter's synchronous flush when the parent process is about to exit
// (uncaught exception, process.exit). Reads {timeout, requests: [{url, headers, body}]} as JSON on
// stdin, posts every request (gzip) in parallel and exits when all are done or the timeout passes.

const http = require('http');
const https = require('https');
const zlib = require('zlib');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  let job;
  try {
    job = JSON.parse(input);
  } catch {
    process.exit(2);
  }
  const timeout = Math.min(Number(job.timeout) || 2500, 10_000);
  setTimeout(() => process.exit(1), timeout).unref();
  let left = job.requests.length;
  if (!left) process.exit(0);
  const done = () => {
    if (--left === 0) process.exit(0);
  };
  for (const r of job.requests) {
    try {
      const url = new URL(r.url);
      const body = zlib.gzipSync(r.body, { level: 3 });
      const req = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST',
        headers: { ...r.headers, 'content-encoding': 'gzip', 'content-length': String(body.length) },
      });
      req.on('response', (res) => {
        res.resume();
        res.on('end', done);
      });
      req.on('error', done);
      req.end(body);
    } catch {
      done();
    }
  }
});
