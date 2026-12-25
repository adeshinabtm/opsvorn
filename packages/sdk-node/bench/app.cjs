'use strict';

// Benchmark target: an Express 5 app with no Opsvorn-specific code.
// - BENCH_APP=hello answers GET /hello/:name with a small JSON body.
// - BENCH_APP=db answers GET /items/:id with a row read through a pg Pool (DATABASE_URL).
//
// run.mjs starts it uninstrumented, with the Opsvorn SDK and with dd-trace. It reads CPU and memory over
// the IPC channel, so measuring adds no HTTP requests (and no spans).

const express = require('express');

const APP = process.env.BENCH_APP || 'hello';
const app = express();

if (APP === 'db') {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  app.get('/items/:id', async (req, res) => {
    const { rows } = await pool.query('SELECT id, name, price FROM bench_items WHERE id = $1', [Number(req.params.id)]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  });
} else {
  app.get('/hello/:name', (req, res) => {
    res.json({ hello: req.params.name });
  });
}

const server = app.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  if (process.send) process.send({ type: 'listening', port: server.address().port });
});

process.on('message', (m) => {
  if (m !== 'stats' || !process.send) return;
  const cpu = process.cpuUsage();
  process.send({ type: 'stats', cpuUs: cpu.user + cpu.system, rss: process.memoryUsage().rss, maxRss: process.resourceUsage().maxRSS * 1024 });
});
