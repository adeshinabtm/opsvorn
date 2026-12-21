// Text matching shared by the in-process index and the direct provider queries: normalization,
// padded trigrams (word starts are distinguishable, so prefixes match) and the match-quality scorer.

const COMBINING = /[\u0300-\u036f]/g;
const SPLIT = /[^\p{L}\p{N}]+/u;
/** Longer words (hashes, ids) only contribute their first characters to the trigram index. */
const MAX_GRAM_WORD = 24;
const MAX_QUERY_WORDS = 6;

export function fold(s: string): string {
  return s.normalize('NFKD').replace(COMBINING, '').toLowerCase();
}

/** Lowercase words (letters and digits); punctuation separates words. */
export function words(s: string): string[] {
  const out: string[] = [];
  for (const w of fold(s).split(SPLIT)) if (w) out.push(w);
  return out;
}

const CAMEL_TEST = /\p{Ll}\p{Lu}/u;
const CAMEL = /(\p{Ll})(\p{Lu})/gu;

/** `words` plus the parts of camelCase words ("PaymentService" also yields "payment" and "service"). */
export function indexWords(s: string): string[] {
  const base = words(s);
  if (!CAMEL_TEST.test(s)) return base;
  const extra = words(s.replace(CAMEL, '$1 $2')).filter((w) => !base.includes(w));
  return extra.length ? [...base, ...extra] : base;
}

/** Trigrams of an indexed word, padded on both sides: "  c", " ch", "che", …, "ut ". */
export function wordGrams(w: string): string[] {
  const s = `  ${w.slice(0, MAX_GRAM_WORD)} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3));
  return [...out];
}

/** Trigrams of a query word in prefix mode (no trailing pad), so "chec" is contained in "checkout". */
export function queryGrams(w: string): string[] {
  const s = `  ${w.slice(0, MAX_GRAM_WORD)}`;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3));
  return [...out];
}

/** Dice similarity of two words' trigram sets, in [0, 1]. */
export function similarity(a: string, b: string): number {
  const ga = wordGrams(a);
  const gb = new Set(wordGrams(b));
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  const dice = (2 * inter) / (ga.length + gb.size);
  if (a.length < 4) return dice;
  // A query word that is still being typed: how much of it a longer word contains.
  const qa = queryGrams(a);
  let hit = 0;
  for (const g of qa) if (gb.has(g)) hit++;
  return Math.max(dice, b.length > a.length ? (hit / qa.length) * 0.85 : 0);
}

export interface PreparedQuery {
  /** Words joined by single spaces. */
  flat: string;
  words: string[];
  /** Prefix-mode trigrams per word (for candidate generation). */
  grams: string[][];
}

export function prepareQuery(q: string): PreparedQuery | null {
  const ws = [...new Set(words(q))].slice(0, MAX_QUERY_WORDS);
  if (!ws.length) return null;
  return { flat: words(q).join(' '), words: ws, grams: ws.map(queryGrams) };
}

export interface PreparedText {
  title: string;
  titleWords: string[];
  sub: string;
  subWords: string[];
  kw: string;
  kwWords: string[];
}

export function prepareText(title: string, subtitle?: string, keywords?: string[]): PreparedText {
  const kwText = keywords?.length ? keywords.join(' ') : '';
  return {
    title: words(title).join(' '),
    titleWords: indexWords(title),
    sub: subtitle ? words(subtitle).join(' ') : '',
    subWords: subtitle ? indexWords(subtitle) : [],
    kw: kwText ? words(kwText).join(' ') : '',
    kwWords: kwText ? indexWords(kwText) : [],
  };
}

/** Every trigram a document is indexed under. */
export function textGrams(t: PreparedText): string[] {
  const out = new Set<string>();
  for (const list of [t.titleWords, t.subWords, t.kwWords]) {
    for (const w of list) for (const g of wordGrams(w)) out.add(g);
  }
  return [...out];
}

/** Best score of one query word against a list of words (0 when nothing is close enough). */
function wordScore(w: string, list: string[]): number {
  let best = 0;
  for (const fw of list) {
    let s = 0;
    if (fw === w) return 1;
    if (fw.startsWith(w)) s = 0.84 + 0.1 * (w.length / fw.length);
    else if (w.length >= 3 && fw.includes(w)) s = 0.6;
    else if (w.length >= 3 && Math.abs(fw.length - w.length) <= Math.max(3, w.length)) {
      const sim = similarity(w, fw);
      if (sim >= 0.45) s = 0.1 + 0.55 * sim;
    }
    if (s > best) best = s;
  }
  return best;
}

/** Match quality of a query against one field, in [0, 1]. Every query word must match something. */
export function fieldScore(field: string, fieldWords: string[], q: PreparedQuery): number {
  if (!field) return 0;
  const qf = q.flat;
  if (field === qf) return 1;
  if (field.startsWith(qf)) return 0.9 + 0.08 * (qf.length / field.length);
  if (field.includes(` ${qf}`)) return 0.8 + 0.06 * (qf.length / field.length);
  if (qf.length >= 3 && field.includes(qf)) return 0.68;
  let sum = 0;
  for (const w of q.words) {
    const s = wordScore(w, fieldWords);
    if (s === 0) return 0;
    sum += s;
  }
  return 0.78 * (sum / q.words.length);
}

/**
 * Match quality of a document: the best of its title, subtitle (×0.6) and keywords (×0.75), or of
 * all its words together (×0.6) when the query words are spread over several fields.
 */
export function scoreText(t: PreparedText, q: PreparedQuery): number {
  let best = fieldScore(t.title, t.titleWords, q);
  if (best >= 0.9) return best;
  if (t.sub) best = Math.max(best, 0.6 * fieldScore(t.sub, t.subWords, q));
  if (t.kw) best = Math.max(best, 0.75 * fieldScore(t.kw, t.kwWords, q));
  if (best === 0 && q.words.length > 1) {
    const all = [...t.titleWords, ...t.subWords, ...t.kwWords];
    best = 0.6 * fieldScore(all.join(' '), all, q);
  }
  return best;
}

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
