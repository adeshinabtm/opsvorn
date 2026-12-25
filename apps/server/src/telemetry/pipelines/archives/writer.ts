// Archive destinations: each batch becomes one gzip NDJSON file, partitioned by date and hour, and
// is recorded in the manifest that rehydration reads.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { pipelineArchiveFiles } from '../../../db/schema';
import type { Ctx } from '../../../engine/context';
import type { WorkingLog } from '../../logs/processors';
import type { ArchiveConfig } from '../destinations/config';
import { item, logRecord } from '../destinations/encode';
import type { Sink } from '../destinations/transports';
import type { ObjectStore } from './store';

const gzip = promisify(zlib.gzip);

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `<prefix>/dt=YYYYMMDD/hour=HH/archive_HHmmss.SSS.<random>.ndjson.gz`, from the oldest event time. */
export function archiveKey(prefix: string, minTs: number, random = crypto.randomBytes(6).toString('hex')): string {
  const d = new Date(Number.isFinite(minTs) ? minTs : Date.now());
  const day = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const hour = pad(d.getUTCHours());
  const file = `archive_${hour}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}.${random}.ndjson.gz`;
  return `${prefix ? `${prefix}/` : ''}dt=${day}/hour=${hour}/${file}`;
}

export function archiveSink(ctx: Ctx, destinationId: string, config: ArchiveConfig, store: ObjectStore): Sink {
  return {
    encode: (e, droppedBy) => {
      const log = e as WorkingLog;
      return item(JSON.stringify(logRecord(log, droppedBy)), log.timestamp);
    },
    async send(items, signal) {
      const raw = Buffer.from(`${items.map((i) => i.text).join('\n')}\n`);
      const body = await gzip(raw);
      let minTs = Infinity;
      let maxTs = -Infinity;
      for (const i of items) {
        if (i.ts < minTs) minTs = i.ts;
        if (i.ts > maxTs) maxTs = i.ts;
      }
      if (!Number.isFinite(minTs)) minTs = maxTs = Date.now();
      const key = archiveKey(config.prefix, minTs);
      await store.put(key, body, signal);
      try {
        await ctx.db.insert(pipelineArchiveFiles).values({
          destinationId,
          path: key,
          minTs: new Date(minTs),
          maxTs: new Date(maxTs),
          events: items.length,
          bytes: body.length,
          rawBytes: raw.length,
        });
      } catch (err) {
        // Not in the manifest, the file could never be rehydrated: remove it and write it again later.
        await store.delete(key).catch(() => undefined);
        throw new Error(`Wrote ${key} but could not record it: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { sent: items.length, bytes: body.length };
    },
    async test(signal) {
      const key = `${config.prefix ? `${config.prefix}/` : ''}.opsvorn-test-${crypto.randomBytes(6).toString('hex')}`;
      await store.put(key, await gzip(Buffer.from('{"message":"Opsvorn archive test"}\n')), signal);
      await store.delete(key, signal);
      return `Wrote and deleted a test file in ${store.where}`;
    },
  };
}
