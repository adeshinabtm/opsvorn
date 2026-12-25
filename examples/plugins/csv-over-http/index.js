'use strict';
// CSV over HTTP: a data source that turns a CSV file into time series or a table.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const DELIMITERS = { comma: ',', semicolon: ';', tab: '\t', pipe: '|' };

/** RFC 4180 parsing: quoted fields, doubled quotes, CRLF or LF line ends. */
function parseCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const toNumber = (s) => (s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : null);

function toTime(s) {
  const n = toNumber(s);
  if (n !== null) return n < 1e11 ? n * 1000 : n;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

async function download(url, ctx) {
  const ttl = Number(ctx.settings.cacheSeconds ?? 30);
  const key = `csv:${ctx.crypto.sha256(url).slice(0, 32)}`;
  if (ttl > 0) {
    const cached = await ctx.kv.get(key);
    if (cached && typeof cached.text === 'string') return cached.text;
  }
  const res = await ctx.http.fetch(url, { headers: { accept: 'text/csv, text/plain;q=0.9, */*;q=0.5' } });
  if (!res.ok) throw new Error(`The CSV URL answered HTTP ${res.status}`);
  const text = res.body;
  if (ttl > 0 && text.length < 60 * 1024) await ctx.kv.set(key, { text }, { ttlSeconds: ttl }).catch((err) => ctx.log.debug(`Not cached: ${err.message}`));
  return text;
}

module.exports = definePlugin({
  datasources: {
    csv: {
      async query(request, ctx) {
        const q = request.query;
        const rows = parseCsv(await download(q.url, ctx), DELIMITERS[q.delimiter] || ',');
        if (!rows.length) return { columns: [], rows: [] };
        const header = rows[0].map((h, i) => h.trim() || `column ${i + 1}`);
        const body = rows.slice(1);
        const timeIndex = q.timeColumn ? header.indexOf(q.timeColumn.trim()) : -1;
        if (q.timeColumn && timeIndex === -1) throw new Error(`There is no column "${q.timeColumn}" (columns: ${header.join(', ')})`);

        if (timeIndex === -1) {
          return { columns: header, rows: body.map((r) => header.map((_, i) => (r[i] === undefined ? null : (toNumber(r[i]) ?? r[i])))) };
        }

        const wanted = (q.valueColumns || []).map((c) => c.trim()).filter(Boolean);
        const valueIndexes = header
          .map((name, i) => i)
          .filter((i) => i !== timeIndex && (wanted.length ? wanted.includes(header[i]) : body.some((r) => toNumber(r[i] ?? '') !== null)));
        const inRange = (t) => !q.limitToRange || (t >= request.range.fromMs && t <= request.range.toMs);
        return {
          series: valueIndexes.map((i) => ({
            name: header[i],
            points: body
              .map((r) => [toTime(r[timeIndex] ?? ''), toNumber(r[i] ?? '')])
              .filter((p) => p[0] !== null && inRange(p[0])),
          })),
        };
      },
    },
  },
});
