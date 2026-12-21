// Stable finding fingerprints. A fingerprint is a hash of the rule, the path, the normalized code
// of the finding's first line (or the secret's keyed hash) and the occurrence index among identical
// keys in the file, so findings keep their identity when lines above them move.
import { createHash } from 'node:crypto';
import { normalizeSnippet } from './text';

export function fingerprintOf(ruleId: string, path: string, key: string, occurrence = 0): string {
  return createHash('sha256').update(`${ruleId}\u0000${path}\u0000${key}\u0000${occurrence}`).digest('hex').slice(0, 32);
}

/** The line-shift tolerant part of a fingerprint: whitespace-normalized code, or the secret hash. */
export function fingerprintKey(snippet: string, secretHash?: string | null): string {
  return secretHash ? `secret:${secretHash}` : normalizeSnippet(snippet);
}

/**
 * Assigns fingerprints to the findings of one scan. Findings with the same rule, path and key get
 * occurrence indexes in line order, so two identical vulnerable lines stay distinct. `ns` scopes
 * rule ids of imported tools.
 */
export function assignFingerprints<T extends { ruleId: string; path: string; line: number; col: number; key: string; ns?: string }>(items: T[]): Array<T & { fingerprint: string }> {
  const sorted = [...items].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.col - b.col);
  const counts = new Map<string, number>();
  return sorted.map((f) => {
    const rule = f.ns ? `${f.ns}:${f.ruleId}` : f.ruleId;
    const id = `${rule}\u0000${f.path}\u0000${f.key}`;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    return { ...f, fingerprint: fingerprintOf(rule, f.path, f.key, n) };
  });
}
