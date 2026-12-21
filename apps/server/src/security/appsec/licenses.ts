// SPDX license expressions: normalization of free-form license strings, parsing, policy evaluation
// against a deny list with wildcards, and a coarse category for the license inventory.

export type LicenseCategory = 'permissive' | 'weak_copyleft' | 'strong_copyleft' | 'network_copyleft' | 'public_domain' | 'proprietary' | 'unknown';

export type LicenseNode = { type: 'id'; id: string } | { type: 'with'; id: string; exception: string } | { type: 'and' | 'or'; items: LicenseNode[] };

const ALIASES: Array<[RegExp, string]> = [
  [/^(the )?mit( license)?$/i, 'MIT'],
  [/^(the )?apache( software)?( license)?(,? (version )?|-|_|\s)?v?2(\.0)?$/i, 'Apache-2.0'],
  [/^asl\s*2(\.0)?$/i, 'Apache-2.0'],
  [/^apache( software)?( license)?$/i, 'Apache-2.0'],
  [/^(new |modified |revised )?bsd( license)?$/i, 'BSD-3-Clause'],
  [/^bsd[- ]?3([- ]clause)?$/i, 'BSD-3-Clause'],
  [/^(simplified |freebsd )?bsd[- ]?2([- ]clause)?$/i, 'BSD-2-Clause'],
  [/^isc( license)?$/i, 'ISC'],
  [/^(gnu )?(general public license|gpl)[ -]?v?2(\.0)?(\+| or later)$/i, 'GPL-2.0-or-later'],
  [/^(gnu )?(general public license|gpl)[ -]?v?2(\.0)?( only)?$/i, 'GPL-2.0-only'],
  [/^(gnu )?(general public license|gpl)[ -]?v?3(\.0)?(\+| or later)$/i, 'GPL-3.0-or-later'],
  [/^(gnu )?(general public license|gpl)[ -]?v?3(\.0)?( only)?$/i, 'GPL-3.0-only'],
  [/^(gnu )?(lesser|library) (general public license|gpl)[ -]?v?2(\.1)?\+?$/i, 'LGPL-2.1-or-later'],
  [/^lgpl[ -]?v?2(\.1)?(\+| or later)?$/i, 'LGPL-2.1-or-later'],
  [/^(gnu )?lesser (general public license|gpl)[ -]?v?3(\.0)?\+?$/i, 'LGPL-3.0-or-later'],
  [/^lgpl[ -]?v?3(\.0)?(\+| or later)?$/i, 'LGPL-3.0-or-later'],
  [/^(gnu )?affero( general public license)?[ -]?v?3(\.0)?\+?$/i, 'AGPL-3.0-or-later'],
  [/^agpl[ -]?v?3(\.0)?(\+| or later)?$/i, 'AGPL-3.0-or-later'],
  [/^(mozilla public license|mpl)[ -]?v?2(\.0)?$/i, 'MPL-2.0'],
  [/^(eclipse public license|epl)[ -]?v?2(\.0)?$/i, 'EPL-2.0'],
  [/^(eclipse public license|epl)[ -]?v?1(\.0)?$/i, 'EPL-1.0'],
  [/^(python software foundation|psf)( license)?$/i, 'PSF-2.0'],
  [/^public domain$/i, 'LicenseRef-Public-Domain'],
  [/^(the )?unlicense$/i, 'Unlicense'],
  [/^cc0( 1\.0)?( universal)?$/i, 'CC0-1.0'],
  [/^(server side public license|sspl)[ -]?v?1?$/i, 'SSPL-1.0'],
  [/^boost( software license)?( 1\.0)?$/i, 'BSL-1.0'],
  [/^zlib$/i, 'Zlib'],
  [/^wtfpl$/i, 'WTFPL'],
  [/^ruby$/i, 'Ruby'],
];

const DEPRECATED: Record<string, string> = {
  'GPL-2.0': 'GPL-2.0-only',
  'GPL-2.0+': 'GPL-2.0-or-later',
  'GPL-3.0': 'GPL-3.0-only',
  'GPL-3.0+': 'GPL-3.0-or-later',
  'LGPL-2.1': 'LGPL-2.1-only',
  'LGPL-2.1+': 'LGPL-2.1-or-later',
  'LGPL-3.0': 'LGPL-3.0-only',
  'LGPL-3.0+': 'LGPL-3.0-or-later',
  'AGPL-3.0': 'AGPL-3.0-only',
  'AGPL-3.0+': 'AGPL-3.0-or-later',
};

function normalizeId(raw: string): string {
  const s = raw.trim();
  if (DEPRECATED[s]) return DEPRECATED[s]!;
  for (const [re, id] of ALIASES) if (re.test(s)) return id;
  if (/^unlicensed$/i.test(s) || /^see license in/i.test(s) || /^proprietary$/i.test(s) || /^commercial$/i.test(s)) return 'LicenseRef-Proprietary';
  return s;
}

/**
 * Normalizes a license string into an SPDX expression: "MIT License" → "MIT", "MIT/Apache-2.0" →
 * "MIT OR Apache-2.0", ["MIT", "ISC"] (a list of declared licenses) → "MIT OR ISC".
 */
export function normalizeLicense(raw: unknown): string {
  if (Array.isArray(raw)) {
    // A list of declared licenses (old package.json "licenses", CycloneDX entries) means a choice between them.
    const parts = raw.map((x) => normalizeLicense(typeof x === 'object' && x ? ((x as { type?: string }).type ?? '') : x)).filter(Boolean);
    return [...new Set(parts)].map((p) => (/ (AND|OR) /.test(p) && parts.length > 1 ? `(${p})` : p)).join(' OR ');
  }
  if (raw && typeof raw === 'object') return normalizeLicense((raw as { type?: unknown }).type ?? '');
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || /^(NOASSERTION|NONE|UNKNOWN)$/i.test(s)) return '';
  if (/[()]|\s(AND|OR|WITH)\s/i.test(s)) {
    return s
      .replace(/\s+(and|or|with)\s+/gi, (_m, op: string) => ` ${op.toUpperCase()} `)
      .split(/(\(|\)|\s(?:AND|OR|WITH)\s)/)
      .map((part) => (/^(\(|\)|\s(?:AND|OR|WITH)\s)$/.test(part) || !part.trim() ? part : normalizeId(part)))
      .join('')
      .trim();
  }
  if (/^[^/]+\/[^/]+$/.test(s) && !/^see license/i.test(s)) {
    return s
      .split('/')
      .map((x) => normalizeId(x))
      .join(' OR ');
  }
  if (s.includes(',') && s.split(',').every((p) => p.trim().length > 1 && p.trim().length < 40)) {
    return s
      .split(',')
      .map((x) => normalizeId(x))
      .join(' OR ');
  }
  return normalizeId(s);
}

export function parseLicense(expr: string): LicenseNode | null {
  const tokens = expr.match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  function atom(): LicenseNode | null {
    const t = next();
    if (t === undefined) return null;
    if (t === '(') {
      const inner = or();
      if (next() !== ')') return null;
      return inner;
    }
    if (t === ')' || /^(AND|OR|WITH)$/i.test(t)) return null;
    const id = normalizeId(t);
    if (peek()?.toUpperCase() === 'WITH') {
      next();
      const exception = next();
      if (!exception) return null;
      return { type: 'with', id, exception };
    }
    return { type: 'id', id };
  }
  function and(): LicenseNode | null {
    const first = atom();
    if (!first) return null;
    const items = [first];
    while (peek()?.toUpperCase() === 'AND') {
      next();
      const n = atom();
      if (!n) return null;
      items.push(n);
    }
    return items.length === 1 ? first : { type: 'and', items };
  }
  function or(): LicenseNode | null {
    const first = and();
    if (!first) return null;
    const items = [first];
    while (peek()?.toUpperCase() === 'OR') {
      next();
      const n = and();
      if (!n) return null;
      items.push(n);
    }
    return items.length === 1 ? first : { type: 'or', items };
  }
  const tree = or();
  return tree && i === tokens.length ? tree : null;
}

/** Simple licenses mentioned by an expression ("MIT OR (GPL-2.0-only WITH Classpath-exception-2.0)" → MIT, GPL-2.0-only). */
export function licenseIds(expr: string): string[] {
  const tree = parseLicense(expr);
  if (!tree) return expr ? [expr] : [];
  const out: string[] = [];
  const walk = (n: LicenseNode) => {
    if (n.type === 'id' || n.type === 'with') out.push(n.id);
    else n.items.forEach(walk);
  };
  walk(tree);
  return [...new Set(out)];
}

/** Matches a license id against a policy pattern: exact (case-insensitive) or a trailing-* prefix ("GPL-*"). */
export function licenseMatches(id: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  const l = id.toLowerCase();
  if (!p) return false;
  if (p.endsWith('*')) return l.startsWith(p.slice(0, -1));
  return l === p || l === p.replace(/-only$/, '') || (DEPRECATED[pattern.trim()] ?? '').toLowerCase() === l;
}

export interface LicenseVerdict {
  /** No alternative of the expression avoids the denied licenses. */
  violation: boolean;
  /** Denied licenses that caused the violation. */
  denied: string[];
}

/** Evaluates an expression against a deny list: OR needs one allowed alternative, AND needs every part allowed. */
export function evaluateLicense(expr: string, deny: string[]): LicenseVerdict {
  if (!expr || !deny.length) return { violation: false, denied: [] };
  const tree = parseLicense(expr) ?? ({ type: 'id', id: expr } as LicenseNode);
  const evalNode = (n: LicenseNode): LicenseVerdict => {
    if (n.type === 'id' || n.type === 'with') {
      const full = n.type === 'with' ? `${n.id} WITH ${n.exception}` : n.id;
      const hit = deny.some((p) => licenseMatches(n.id, p) || licenseMatches(full, p));
      return { violation: hit, denied: hit ? [n.id] : [] };
    }
    const parts = n.items.map(evalNode);
    if (n.type === 'and') {
      const bad = parts.filter((p) => p.violation);
      return { violation: bad.length > 0, denied: [...new Set(bad.flatMap((p) => p.denied))] };
    }
    if (parts.some((p) => !p.violation)) return { violation: false, denied: [] };
    return { violation: true, denied: [...new Set(parts.flatMap((p) => p.denied))] };
  };
  return evalNode(tree);
}

const CATEGORY_RANK: Record<LicenseCategory, number> = {
  public_domain: 0,
  permissive: 1,
  weak_copyleft: 2,
  unknown: 3,
  strong_copyleft: 4,
  network_copyleft: 5,
  proprietary: 6,
};

function categoryOfId(id: string): LicenseCategory {
  const l = id.toUpperCase();
  if (!l) return 'unknown';
  if (/^(CC0|UNLICENSE|LICENSEREF-PUBLIC-DOMAIN|0BSD|WTFPL)/.test(l)) return 'public_domain';
  if (/^(AGPL|SSPL|OSL-3|RPL|EUPL)/.test(l)) return 'network_copyleft';
  if (/^(GPL|CC-BY-SA|CC-BY-NC-SA)/.test(l)) return 'strong_copyleft';
  if (/^(LGPL|MPL|EPL|CDDL|CPL|CECILL-C|MS-RL|ARTISTIC-1)/.test(l)) return 'weak_copyleft';
  if (/^LICENSEREF-PROPRIETARY|^CC-BY-NC|^BUSL|^ELASTIC/.test(l)) return 'proprietary';
  if (/^(MIT|ISC|BSD|APACHE|ZLIB|PSF|PYTHON|BSL-1|X11|ARTISTIC-2|UNICODE|CC-BY-[0-9]|BLUEOAK|POSTGRESQL|NCSA|RUBY|MS-PL|CURL|OPENSSL|HPND|W3C|JSON)/.test(l)) return 'permissive';
  return 'unknown';
}

/** Coarse category: the most permissive option of an OR, the most restrictive part of an AND. */
export function licenseCategory(expr: string): LicenseCategory {
  if (!expr) return 'unknown';
  const tree = parseLicense(expr);
  if (!tree) return categoryOfId(expr);
  const walk = (n: LicenseNode): LicenseCategory => {
    if (n.type === 'id' || n.type === 'with') return categoryOfId(n.id);
    const cats = n.items.map(walk);
    const pick = n.type === 'or' ? Math.min : Math.max;
    const rank = pick(...cats.map((c) => CATEGORY_RANK[c]));
    return (Object.keys(CATEGORY_RANK) as LicenseCategory[]).find((c) => CATEGORY_RANK[c] === rank) ?? 'unknown';
  };
  return walk(tree);
}

export const DEFAULT_LICENSE_DENY = ['AGPL-*', 'GPL-*', 'SSPL-1.0'];
