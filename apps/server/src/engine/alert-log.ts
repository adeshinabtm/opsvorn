import type { DB } from '../db/client';
import { alertLogs } from '../db/schema';

/** Takes the database or a transaction, so a status change and its timeline entry can commit together. */
export async function addAlertLog(
  db: Pick<DB, 'insert'>,
  alertId: number,
  event: string,
  message: string,
  userId: string | null = null,
  meta: Record<string, unknown> | null = null,
): Promise<void> {
  await db.insert(alertLogs).values({ alertId, event, message: message.slice(0, 2000), userId, meta });
}
