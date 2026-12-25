// Converts the records of an Azure diagnostic-settings stream (resource logs, Activity Log and
// Application Insights tables, as the Opsvorn forwarder or any Event Hub consumer posts them) into
// logs, spans and change events.
import type { LogInput } from '../types';
import { clip } from '../intake/common';
import { ACTIVITY_CATEGORIES, activityCategory, mapActivity } from './activity';
import { APP_INSIGHTS_TABLES, appInsightsLog, appInsightsSpan } from './appinsights';
import { categoryHandler, nsgFlowLogs } from './categories';
import { type AzureBatch, finishDraft, genericFill, newBatch, newDraft } from './draft';
import { azureCategoryLabel } from '../../shared/azure';
import { parseResourceId } from './resource-id';
import { Fields, noteError, objectOf } from './util';

/** Records of one push beyond which the rest are rejected (the forwarder sends ≤ 1 MB batches). */
export const MAX_AZURE_RECORDS = 20_000;

/** Category of a record: `category` (diagnostic settings), else the Log Analytics table (`Type`). */
export function recordCategory(f: Fields): string {
  return f.str('category', 'Category') ?? f.str('Type', 'type', '$table') ?? '';
}

function countCategory(batch: AzureBatch, category: string, n = 1): void {
  const key = category || 'Other';
  const cur = batch.categories.get(key.toLowerCase());
  if (cur) cur.count += n;
  else batch.categories.set(key.toLowerCase(), { label: azureCategoryLabel(key), count: n });
}

/** Maps one record into the batch. */
function convertRecord(batch: AzureBatch, raw: unknown, now: number): void {
  if (typeof raw === 'string') {
    if (!raw.trim()) return;
    batch.logs.records.push({ timestamp: now, status: 'info', message: clip(raw, 100_000), service: null, host: null, source: 'azure', env: null, attributes: {}, tags: {} });
    countCategory(batch, 'Other');
    return;
  }
  const obj = objectOf(raw);
  if (!obj) {
    batch.logs.invalid++;
    noteError(batch.logs.errors, 'record is not a JSON object');
    return;
  }
  const f = new Fields(obj);
  const category = recordCategory(f);
  const lc = category.toLowerCase();

  if (APP_INSIGHTS_TABLES.has(lc)) {
    countCategory(batch, category);
    if (lc === 'apprequests' || lc === 'appdependencies') {
      const resource = parseResourceId(f.get('resourceId', '_ResourceId', 'ResourceId'));
      const span = appInsightsSpan(obj, lc, resource?.name ?? null);
      if (typeof span === 'string') {
        batch.spans.invalid++;
        noteError(batch.spans.errors, span);
      } else {
        batch.spans.records.push(span);
      }
      return;
    }
    batch.logs.records.push(appInsightsLog(obj, lc, now));
    return;
  }

  const props = objectOf(f.get('properties'));
  const isActivity = ACTIVITY_CATEGORIES.has(lc) || (props !== null && 'eventCategory' in props);
  // Log Analytics exports (ContainerLogV2, App* tables…) carry columns at the top level.
  const flat = props === null && f.key('Type', '_ResourceId') !== null;
  const d = newDraft(obj, category, now, flat);

  if (isActivity) {
    countCategory(batch, activityCategory(d));
    const change = mapActivity(d);
    if (change) batch.changes.push(change);
    batch.logs.records.push(finishDraft(d));
    return;
  }
  if (lc === 'networksecuritygroupflowevent' || (d.p.get('flows') !== undefined && /flow/i.test(category))) {
    const { logs, dropped } = nsgFlowLogs(d);
    // One flow record holds many tuples: the page counts the logs they become.
    countCategory(batch, category, logs.length);
    batch.logs.records.push(...logs);
    if (dropped) {
      batch.logs.invalid += dropped;
      noteError(batch.logs.errors, `NSG flow record cut at ${logs.length} tuples (${dropped} dropped)`);
    }
    return;
  }
  countCategory(batch, category);
  const handler = categoryHandler(category, d.ref?.provider ?? null);
  if (handler) handler(d);
  else genericFill(d);
  batch.logs.records.push(finishDraft(d, flat));
}

/** Converts the parsed records of an Azure push. */
export function convertAzureRecords(records: unknown[], now = Date.now()): AzureBatch {
  const batch = newBatch();
  const n = Math.min(records.length, MAX_AZURE_RECORDS);
  for (let i = 0; i < n; i++) {
    try {
      convertRecord(batch, records[i], now);
    } catch (err) {
      batch.logs.invalid++;
      noteError(batch.logs.errors, `record ${i}: ${(err as Error).message}`);
    }
  }
  if (records.length > n) {
    batch.logs.invalid += records.length - n;
    noteError(batch.logs.errors, `only the first ${MAX_AZURE_RECORDS} records of a request are accepted`);
  }
  for (const log of batch.logs.records) clampLog(log);
  return batch;
}

/** Keeps messages within the log store's limits (the store clips too; this keeps attrs sane). */
function clampLog(log: LogInput): void {
  if (log.message.length > 100_000) log.message = clip(log.message, 100_000);
}

export type { AzureBatch } from './draft';
