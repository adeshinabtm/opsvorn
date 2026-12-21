// In-process inverted trigram index. Posting lists are append-only arrays of document numbers; a
// changed or removed document is tombstoned and the lists are compacted once enough of them pile up,
// so memory stays proportional to the live documents.
import type { IndexDoc } from './types';
import { prepareText, scoreText, textGrams, type PreparedQuery, type PreparedText } from './text';

export interface IndexEntry {
  n: number;
  type: string;
  doc: IndexDoc;
  text: PreparedText;
  sig: string;
  updated: number;
}

export interface IndexMatch {
  entry: IndexEntry;
  score: number;
}

const signature = (d: IndexDoc) => `${d.title}\u0001${d.subtitle ?? ''}\u0001${(d.keywords ?? []).join('\u0002')}`;

const toTime = (v: IndexDoc['updatedAt']) => {
  if (!v) return 0;
  const t = typeof v === 'string' ? Date.parse(v) : v.getTime();
  return Number.isFinite(t) ? t : 0;
};

export class InvertedIndex {
  private docs: (IndexEntry | undefined)[] = [];
  private postings = new Map<string, number[]>();
  private types = new Map<string, Map<string, number>>();
  private dead = 0;
  private live = 0;

  get size(): number {
    return this.live;
  }

  count(type: string): number {
    return this.types.get(type)?.size ?? 0;
  }

  typeNames(): string[] {
    return [...this.types.keys()];
  }

  get(type: string, id: string): IndexEntry | undefined {
    const n = this.types.get(type)?.get(id);
    return n === undefined ? undefined : this.docs[n];
  }

  /** Adds or updates a document. Returns false when it was already indexed with the same text. */
  upsert(type: string, doc: IndexDoc): boolean {
    let ids = this.types.get(type);
    if (!ids) this.types.set(type, (ids = new Map()));
    const sig = signature(doc);
    const prev = ids.get(doc.id);
    if (prev !== undefined) {
      const e = this.docs[prev]!;
      if (e.sig === sig) {
        e.doc = doc;
        e.updated = toTime(doc.updatedAt);
        return false;
      }
      this.tombstone(prev);
      this.maybeCompact();
    }
    const n = this.docs.length;
    const entry: IndexEntry = { n, type, doc, text: prepareText(doc.title, doc.subtitle, doc.keywords), sig, updated: toTime(doc.updatedAt) };
    this.docs.push(entry);
    ids.set(doc.id, n);
    this.live++;
    this.post(entry);
    return true;
  }

  remove(type: string, id: string): boolean {
    const ids = this.types.get(type);
    const n = ids?.get(id);
    if (!ids || n === undefined) return false;
    ids.delete(id);
    this.tombstone(n);
    this.maybeCompact();
    return true;
  }

  /** Full reload of one type: upserts `docs` and drops every other document of that type. */
  replaceType(type: string, docs: IndexDoc[]): { added: number; removed: number } {
    const keep = new Set<string>();
    let added = 0;
    for (const d of docs) {
      keep.add(d.id);
      if (this.upsert(type, d)) added++;
    }
    let removed = 0;
    const ids = this.types.get(type);
    if (ids) {
      for (const [id, n] of [...ids]) {
        if (keep.has(id)) continue;
        ids.delete(id);
        this.tombstone(n);
        removed++;
      }
      if (!ids.size) this.types.delete(type);
    }
    this.maybeCompact();
    return { added, removed };
  }

  dropType(type: string): void {
    this.replaceType(type, []);
  }

  /** Oldest documents of a type first (by updatedAt), for enforcing a per-type cap. */
  trimType(type: string, max: number): number {
    const ids = this.types.get(type);
    if (!ids || ids.size <= max) return 0;
    const entries = [...ids.values()].map((n) => this.docs[n]!).sort((a, b) => a.updated - b.updated);
    const drop = entries.slice(0, ids.size - max);
    for (const e of drop) {
      ids.delete(e.doc.id);
      this.tombstone(e.n);
    }
    this.maybeCompact();
    return drop.length;
  }

  /**
   * Scores every document that shares enough trigrams with each query word (all of them for words of
   * up to three characters, so short words match as prefixes; half of them for longer words, which
   * tolerates typos). `accept` filters by type and permissions before scoring.
   */
  search(q: PreparedQuery, accept: (e: IndexEntry) => boolean): IndexMatch[] {
    let cands: number[] | null = null;
    const total = this.docs.length;
    for (let wi = 0; wi < q.words.length; wi++) {
      const grams = q.grams[wi]!;
      const need = q.words[wi]!.length <= 3 ? grams.length : Math.max(2, Math.ceil(grams.length * 0.5));
      const counts = new Uint8Array(total);
      const touched: number[] | null = cands === null ? [] : null;
      for (const g of grams) {
        const list = this.postings.get(g);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const n = list[i]!;
          if (touched && counts[n] === 0) touched.push(n);
          counts[n]!++;
        }
      }
      cands = (cands ?? touched!).filter((n) => counts[n]! >= need);
      if (!cands.length) return [];
    }
    const out: IndexMatch[] = [];
    for (const n of cands ?? []) {
      const e = this.docs[n];
      if (!e || !accept(e)) continue;
      const score = scoreText(e.text, q);
      if (score > 0) out.push({ entry: e, score });
    }
    return out;
  }

  /** Documents of the given types, most recently updated first (browsing without a query). */
  list(types: Set<string> | null, accept: (e: IndexEntry) => boolean, limit: number): IndexEntry[] {
    const out: IndexEntry[] = [];
    for (const [type, ids] of this.types) {
      if (types && !types.has(type)) continue;
      for (const n of ids.values()) {
        const e = this.docs[n]!;
        if (accept(e)) out.push(e);
      }
    }
    out.sort((a, b) => b.updated - a.updated || a.doc.title.localeCompare(b.doc.title));
    return out.slice(0, limit);
  }

  stats(): { docs: number; tombstones: number; grams: number; postings: number } {
    let postings = 0;
    for (const l of this.postings.values()) postings += l.length;
    return { docs: this.live, tombstones: this.dead, grams: this.postings.size, postings };
  }

  private post(e: IndexEntry): void {
    for (const g of textGrams(e.text)) {
      const list = this.postings.get(g);
      if (list) list.push(e.n);
      else this.postings.set(g, [e.n]);
    }
  }

  private tombstone(n: number): void {
    if (!this.docs[n]) return;
    this.docs[n] = undefined;
    this.dead++;
    this.live--;
  }

  private maybeCompact(): void {
    if (this.dead < 512 || this.dead < this.live * 0.25) return;
    const docs = this.docs.filter((e): e is IndexEntry => Boolean(e));
    this.docs = [];
    this.postings = new Map();
    this.dead = 0;
    for (const ids of this.types.values()) ids.clear();
    for (const e of docs) {
      e.n = this.docs.length;
      this.docs.push(e);
      this.types.get(e.type)!.set(e.doc.id, e.n);
      this.post(e);
    }
  }
}
