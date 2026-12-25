// A database read through a private location: every read of DbmSource becomes a call to the runner
// there, which keeps the connections open (runner/answer.ts).
import type { DbmSource } from './source';

export const DBM_READS = [
  'info',
  'statements',
  'activity',
  'databaseStats',
  'replication',
  'tables',
  'indexes',
  'explain',
  'listTables',
  'columns',
  'newest',
  'rowCount',
  'nullCount',
] as const satisfies readonly Exclude<keyof DbmSource, 'close'>[];

export type DbmRead = (typeof DBM_READS)[number];
type Reads = Omit<DbmSource, 'close'>;

export function remoteDbmSource(call: (read: DbmRead, args: unknown[]) => Promise<unknown>): DbmSource {
  const reads = Object.fromEntries(DBM_READS.map((read) => [read, (...args: unknown[]) => call(read, args)])) as unknown as Reads;
  return { ...reads, close: async () => undefined };
}
