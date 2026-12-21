// CVSS base scores from vector strings (v3.0/v3.1 and v2 computed exactly from the FIRST formulas;
// v4 vectors get an estimated severity) and severity buckets for OSV records.

export type VulnSeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

function metrics(vector: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of vector.trim().split('/')) {
    const [k, v] = part.split(':');
    if (k && v) out.set(k.toUpperCase(), v.toUpperCase());
  }
  return out;
}

/** CVSS v3.1 "Roundup": the smallest one-decimal number >= input, robust to floating point noise. */
function roundUp(x: number): number {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

/** Base score of a CVSS v3.x vector ("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" → 9.8), or null. */
export function cvss3Score(vector: string): number | null {
  const m = metrics(vector);
  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.get('AV') ?? ''];
  const AC = { L: 0.77, H: 0.44 }[m.get('AC') ?? ''];
  const UI = { N: 0.85, R: 0.62 }[m.get('UI') ?? ''];
  const S = m.get('S');
  const cia = (k: string) => ({ H: 0.56, L: 0.22, N: 0 })[m.get(k) ?? ''];
  const C = cia('C');
  const I = cia('I');
  const A = cia('A');
  const changed = S === 'C';
  const PR = changed ? { N: 0.85, L: 0.68, H: 0.5 }[m.get('PR') ?? ''] : { N: 0.85, L: 0.62, H: 0.27 }[m.get('PR') ?? ''];
  if ([AV, AC, UI, C, I, A, PR].some((x) => x === undefined) || (S !== 'U' && S !== 'C')) return null;
  const iss = 1 - (1 - C!) * (1 - I!) * (1 - A!);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  const exploitability = 8.22 * AV! * AC! * PR! * UI!;
  if (impact <= 0) return 0;
  return changed ? roundUp(Math.min(1.08 * (impact + exploitability), 10)) : roundUp(Math.min(impact + exploitability, 10));
}

/** Base score of a CVSS v2 vector ("AV:N/AC:L/Au:N/C:P/I:P/A:P" → 7.5), or null. */
export function cvss2Score(vector: string): number | null {
  const m = metrics(vector.replace(/^\(|\)$/g, ''));
  const AV = { L: 0.395, A: 0.646, N: 1 }[m.get('AV') ?? ''];
  const AC = { H: 0.35, M: 0.61, L: 0.71 }[m.get('AC') ?? ''];
  const Au = { M: 0.45, S: 0.56, N: 0.704 }[m.get('AU') ?? ''];
  const cia = (k: string) => ({ N: 0, P: 0.275, C: 0.66 })[m.get(k) ?? ''];
  const C = cia('C');
  const I = cia('I');
  const A = cia('A');
  if ([AV, AC, Au, C, I, A].some((x) => x === undefined)) return null;
  const impact = 10.41 * (1 - (1 - C!) * (1 - I!) * (1 - A!));
  const exploitability = 20 * AV! * AC! * Au!;
  const f = impact === 0 ? 0 : 1.176;
  return Math.round((0.6 * impact + 0.4 * exploitability - 1.5) * f * 10) / 10;
}

/** Estimated severity of a CVSS v4 vector (the v4 score needs FIRST's lookup tables; this keeps the ordering useful). */
export function cvss4Severity(vector: string): VulnSeverity | null {
  const m = metrics(vector);
  if (!m.has('AV') || !m.has('VC')) return null;
  const high = ['VC', 'VI', 'VA', 'SC', 'SI', 'SA'].filter((k) => m.get(k) === 'H').length;
  const low = ['VC', 'VI', 'VA', 'SC', 'SI', 'SA'].filter((k) => m.get(k) === 'L').length;
  const remote = m.get('AV') === 'N';
  const easy = m.get('AC') === 'L' && m.get('AT') !== 'P' && m.get('PR') === 'N' && m.get('UI') === 'N';
  if (high >= 2 && remote && easy) return 'critical';
  if (high >= 1 && (remote || easy)) return 'high';
  if (high >= 1 || low >= 1) return 'medium';
  return 'low';
}

export function severityFromScore(score: number, version: 2 | 3 = 3): VulnSeverity {
  if (version === 2) return score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return 'low';
}

const LABEL_SEVERITY: Record<string, VulnSeverity> = {
  CRITICAL: 'critical',
  HIGH: 'high',
  IMPORTANT: 'high',
  MODERATE: 'medium',
  MEDIUM: 'medium',
  LOW: 'low',
  NEGLIGIBLE: 'low',
};

export interface OsvSeverityInput {
  severity?: Array<{ type?: string; score?: string }>;
  database_specific?: Record<string, unknown>;
  affected?: Array<{ ecosystem_specific?: Record<string, unknown>; database_specific?: Record<string, unknown>; severity?: Array<{ type?: string; score?: string }> }>;
}

/** Severity, score and vector of an OSV record: CVSS v3 first, then the database label, then v4/v2 estimates. */
export function osvSeverity(rec: OsvSeverityInput): { severity: VulnSeverity; score: number | null; vector: string | null } {
  const entries = [...(rec.severity ?? []), ...(rec.affected ?? []).flatMap((a) => a.severity ?? [])];
  for (const e of entries) {
    if (e.type === 'CVSS_V3' && e.score) {
      const score = cvss3Score(e.score);
      if (score !== null) return { severity: severityFromScore(score), score, vector: e.score };
    }
  }
  const labels = [rec.database_specific?.severity, ...(rec.affected ?? []).flatMap((a) => [a.ecosystem_specific?.severity, a.database_specific?.severity])];
  const label = labels.map((l) => (typeof l === 'string' ? LABEL_SEVERITY[l.toUpperCase()] : undefined)).find(Boolean);
  const v4 = entries.find((e) => e.type === 'CVSS_V4' && e.score);
  if (label) return { severity: label, score: null, vector: v4?.score ?? null };
  if (v4?.score) {
    const sev = cvss4Severity(v4.score);
    if (sev) return { severity: sev, score: null, vector: v4.score };
  }
  const v2 = entries.find((e) => e.type === 'CVSS_V2' && e.score);
  if (v2?.score) {
    const score = cvss2Score(v2.score);
    if (score !== null) return { severity: severityFromScore(score, 2), score, vector: v2.score };
  }
  return { severity: 'unknown', score: null, vector: null };
}
