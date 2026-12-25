// ServiceNow Table API client for the incident table, plus the payload of the documented business rule.
import crypto from 'node:crypto';
import type { OpenConnection } from './connections';
import { basicAuth, callJson, trimUrl } from './http';

const headers = (conn: OpenConnection) => ({ authorization: basicAuth(String(conn.config.username ?? ''), conn.secrets.password ?? '') });
const table = (conn: OpenConnection, path = '') => `${trimUrl(conn.config.instanceUrl)}/api/now/table/incident${path}`;

/** Journal entries get the same id from the business rule and from polling, so neither path imports one twice. */
const journalId = (sysId: string, body: string) => `sn:${crypto.createHash('sha1').update(`${sysId}|${body}`).digest('hex').slice(0, 24)}`;

export const snRecordUrl = (conn: OpenConnection, sysId: string) =>
  `${trimUrl(conn.config.instanceUrl)}/nav_to.do?uri=${encodeURIComponent(`incident.do?sys_id=${sysId}`)}`;

export async function snTest(conn: OpenConnection): Promise<{ instance: string; user: string }> {
  await callJson(table(conn), { headers: headers(conn), query: { sysparm_limit: 1, sysparm_fields: 'sys_id' } });
  return { instance: new URL(trimUrl(conn.config.instanceUrl)).host, user: String(conn.config.username ?? '') };
}

export interface SnRecordInput {
  shortDescription: string;
  description: string;
  /** "urgency/impact", e.g. "1/2". */
  priority?: string;
  assignmentGroup?: string;
  category?: string;
  correlationId: string;
  extraFields?: Record<string, unknown>;
}

export function urgencyImpact(value: string | undefined): { urgency?: string; impact?: string } {
  const m = /^\s*([1-3])\s*\/\s*([1-3])\s*$/.exec(value ?? '');
  return m ? { urgency: m[1], impact: m[2] } : {};
}

export async function snCreate(conn: OpenConnection, input: SnRecordInput): Promise<{ sysId: string; number: string; url: string }> {
  const body: Record<string, unknown> = {
    short_description: input.shortDescription.replace(/\s+/g, ' ').slice(0, 160),
    description: input.description,
    correlation_id: input.correlationId,
    correlation_display: 'Opsvorn',
    ...urgencyImpact(input.priority),
    ...(input.assignmentGroup ? { assignment_group: input.assignmentGroup } : {}),
    ...(input.category ? { category: input.category } : {}),
    ...(input.extraFields ?? {}),
  };
  const res = await callJson<{ result: { sys_id: string; number: string } }>(table(conn), { method: 'POST', headers: headers(conn), body });
  const sysId = res?.result?.sys_id;
  if (!sysId) throw new Error('ServiceNow did not return the new record');
  return { sysId, number: res.result.number ?? sysId, url: snRecordUrl(conn, sysId) };
}

export async function snPatch(conn: OpenConnection, sysId: string, fields: Record<string, unknown>): Promise<void> {
  await callJson(table(conn, `/${encodeURIComponent(sysId)}`), { method: 'PATCH', headers: headers(conn), body: fields });
}

export async function snGet(conn: OpenConnection, sysId: string): Promise<{ state: string | null; number: string | null }> {
  const res = await callJson<{ result?: { state?: string; number?: string } }>(table(conn, `/${encodeURIComponent(sysId)}`), {
    headers: headers(conn),
    query: { sysparm_fields: 'state,number', sysparm_display_value: 'false' },
  });
  return { state: res?.result?.state != null ? String(res.result.state) : null, number: res?.result?.number ?? null };
}

/** Additional comments and work notes added after `since` by someone other than the integration user. */
export async function snJournal(conn: OpenConnection, sysId: string, since: Date | null): Promise<Array<{ id: string; body: string; author: string; at: string }>> {
  const after = since ? `^sys_created_on>${since.toISOString().slice(0, 19).replace('T', ' ')}` : '';
  const res = await callJson<{ result?: Array<{ sys_id: string; value: string; sys_created_by: string; sys_created_on: string }> }>(
    `${trimUrl(conn.config.instanceUrl)}/api/now/table/sys_journal_field`,
    {
      headers: headers(conn),
      query: {
        sysparm_query: `element_id=${sysId}^elementINcomments,work_notes${after}^ORDERBYsys_created_on`,
        sysparm_fields: 'sys_id,value,sys_created_by,sys_created_on',
        sysparm_limit: 50,
      },
    },
  );
  const self = String(conn.config.username ?? '').toLowerCase();
  return (res?.result ?? [])
    .filter((j) => j.sys_created_by?.toLowerCase() !== self && j.value?.trim())
    .map((j) => ({ id: journalId(sysId, j.value.trim()), body: j.value.trim(), author: j.sys_created_by, at: j.sys_created_on }));
}

export interface SnHookEvent {
  sysId: string | null;
  number: string | null;
  state: string | null;
  updatedBy: string | null;
  comment: { id: string; body: string; author: string } | null;
}

const JOURNAL_HEADER = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) - (.+?) \((Additional comments|Work notes)\)\s*\n/;

/** Normalizes the business rule payload: {sys_id, number, state, comments|work_notes, updated_by}. */
export function parseSnHook(payload: any): SnHookEvent {
  const raw = String(payload?.comments || payload?.work_notes || '').replace(/\r\n/g, '\n');
  let comment: SnHookEvent['comment'] = null;
  if (raw.trim()) {
    const m = JOURNAL_HEADER.exec(raw);
    const body = (m ? raw.slice(m[0].length) : raw).trim();
    const author = m?.[2] ?? String(payload?.updated_by ?? 'ServiceNow user');
    if (body) comment = { id: journalId(String(payload?.sys_id ?? ''), body), body, author };
  }
  return {
    sysId: payload?.sys_id ? String(payload.sys_id) : null,
    number: payload?.number ? String(payload.number) : null,
    state: payload?.state != null && payload.state !== '' ? String(payload.state) : null,
    updatedBy: payload?.updated_by ? String(payload.updated_by) : null,
    comment,
  };
}
