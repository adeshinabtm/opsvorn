// @ts-check
'use strict';

// Just enough semver to gate instrumentations by package version: comparators (>=, >, <=, <, =),
// caret, tilde, x-ranges and `||`. Prerelease tags are ignored (5.0.0-beta.1 counts as 5.0.0).

/** @param {string} v @returns {[number, number, number] | undefined} */
function parse(v) {
  const m = /^\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(v);
  if (!m) return undefined;
  const n = (/** @type {string | undefined} */ s) => (s === undefined || s === 'x' || s === '*' ? 0 : Number(s));
  return [Number(m[1]), n(m[2]), n(m[3])];
}

/** @param {[number, number, number]} a @param {[number, number, number]} b */
function cmp(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Number of explicit numeric parts in a partial version ("4" → 1, "4.2" → 2, "4.x" → 1). @param {string} v */
function precision(v) {
  const parts = v.replace(/^v/, '').split('-')[0].split('.');
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) break;
    n++;
  }
  return n;
}

/**
 * @param {[number, number, number]} version
 * @param {string} comp
 */
function test(version, comp) {
  if (comp === '' || comp === '*' || comp === 'x') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comp);
  if (!m) return false;
  const op = m[1] || '';
  const raw = m[2];
  const target = parse(raw);
  if (!target) return false;
  const p = precision(raw);
  if (op === '^') {
    /** @type {[number, number, number]} */
    let upper;
    if (target[0] > 0 || p === 1) upper = [target[0] + 1, 0, 0];
    else if (target[1] > 0 || p === 2) upper = [0, target[1] + 1, 0];
    else upper = [0, 0, target[2] + 1];
    return cmp(version, target) >= 0 && cmp(version, upper) < 0;
  }
  if (op === '~') {
    /** @type {[number, number, number]} */
    const upper = p >= 2 ? [target[0], target[1] + 1, 0] : [target[0] + 1, 0, 0];
    return cmp(version, target) >= 0 && cmp(version, upper) < 0;
  }
  if (op === '' || op === '=') {
    if (p >= 3) return cmp(version, target) === 0;
    if (p === 2) return version[0] === target[0] && version[1] === target[1];
    return version[0] === target[0];
  }
  const c = cmp(version, target);
  if (op === '>=') return c >= 0;
  if (op === '>') {
    // ">4" means ">=5.0.0", ">4.2" means ">=4.3.0".
    if (p === 1) return version[0] > target[0];
    if (p === 2) return version[0] > target[0] || (version[0] === target[0] && version[1] > target[1]);
    return c > 0;
  }
  if (op === '<') return c < 0;
  // "<=4" means "<5.0.0".
  if (p === 1) return version[0] <= target[0];
  if (p === 2) return version[0] < target[0] || (version[0] === target[0] && version[1] <= target[1]);
  return c <= 0;
}

/**
 * @param {string} version
 * @param {string} range
 */
function satisfies(version, range) {
  const v = parse(version);
  if (!v) return false;
  return range.split('||').some((alt) => {
    const comps = alt.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/);
    return comps.every((c) => test(v, c));
  });
}

module.exports = { satisfies, parse };
