'use strict';
// Started with the SDK by test/hooks.test.js (`-r register.cjs`, `--import register.mjs`, or
// FIXTURE_INIT=1 for a programmatic init): an express app using pg, ioredis and pino that calls
// itself through fetch and http, prints a summary and exits. Line numbers of the routes are asserted.
if (process.env.FIXTURE_INIT) require('../..').init();

const http = require('node:http');
const express = require('express');
const pino = require('pino');
const Redis = require('ioredis');
const pg = require('pg');

const logger = pino();
const redis = new Redis({ host: '127.0.0.1', port: Number(process.env.REDIS_PORT), maxRetriesPerRequest: 1 });
const db = process.env.PG_URL ? new pg.Pool({ connectionString: process.env.PG_URL, max: 2 }) : undefined;

const app = express();
app.get('/users/:id', async function getUser(req, res) {
  const id = Number(req.params.id);
  const cached = await redis.get(`user:${id}`);
  const row = db ? (await db.query('SELECT $1::int AS id, current_database() AS database', [id])).rows[0] : undefined;
  logger.info({ userId: id }, 'loaded user');
  res.json({ id, cached, row });
});
app.get('/fail', function failingRoute() {
  throw new Error('inventory unavailable');
});
app.get('/db-error', async (req, res, next) => {
  try {
    await db?.query('SELECT * FROM opsvorn_missing_table');
    res.end();
  } catch (err) {
    next(err);
  }
});
app.get('/chain', async (req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const viaFetch = await fetch(`${base}/users/7`).then((r) => r.json());
  const viaHttp = await new Promise((resolve, reject) => {
    http
      .get(`${base}/users/8`, (r) => {
        let body = '';
        r.setEncoding('utf8');
        r.on('data', (c) => (body += c));
        r.on('end', () => resolve(JSON.parse(body)));
      })
      .on('error', reject);
  });
  res.json({ viaFetch, viaHttp });
});

const server = app.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const statuses = {};
  for (const path of ['/chain', '/fail', ...(db ? ['/db-error'] : [])]) {
    const res = await fetch(base + path);
    await res.text();
    statuses[path] = res.status;
  }
  process.stderr.write(`${JSON.stringify({ statuses })}\n`);
  server.close();
  redis.disconnect();
  await db?.end();
});
