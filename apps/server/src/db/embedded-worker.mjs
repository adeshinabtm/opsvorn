// The embedded database's own thread; src/db/embedded.ts is the other end. Plain JavaScript, so that a
// worker can load it whether or not a TypeScript loader is registered.
import { parentPort, workerData } from 'node:worker_threads';
import { PGlite, types } from '@electric-sql/pglite';

const same = (value) => value;
// Drizzle parses these itself.
const parsers = { [types.TIMESTAMP]: same, [types.TIMESTAMPTZ]: same, [types.INTERVAL]: same, [types.DATE]: same };

const db = new PGlite(workerData.dir);

const run = {
  ready: () => db.waitReady,
  query: ({ sql, params, rowMode }) => db.query(sql, params, { rowMode, parsers }),
  exec: ({ sql }) => db.exec(sql),
  close: () => db.close(),
};

parentPort.on('message', async (message) => {
  const { id, kind } = message;
  try {
    const result = await run[kind](message);
    parentPort.postMessage({ id, result: kind === 'query' ? { rows: result.rows, fields: result.fields, affectedRows: result.affectedRows } : undefined });
  } catch (err) {
    // The severity, code, detail and so on; not the query and its options, which can't be sent.
    const facts = Object.entries(err ?? {}).filter(([key, value]) => key !== 'query' && ['string', 'number'].includes(typeof value));
    parentPort.postMessage({ id, error: { ...Object.fromEntries(facts), name: err?.name, message: err?.message ?? String(err) } });
  }
  if (kind === 'close') process.exit(0);
});
