// The notebook being edited: local edits autosave after a short pause, each save carries the version
// it was based on, and a newer version saved by someone else is merged in cell by cell (or reported
// as a conflict when both sides changed the same cell).
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { Notebook } from '@shared/notebooks';
import { ApiError, errorMessage } from '../../lib/api';
import { toast } from '../../lib/toast';
import { nbKeys, NotebookConflict, notebooksApi, type NotebookDoc } from './api';
import { docOf, mergeDocs, sameJson } from './lib';
import { SESSION_ID } from './live';

export type SaveStatus = 'saved' | 'pending' | 'saving' | 'error' | 'conflict';

const SAVE_DELAY_MS = 1200;
const RETRY_DELAY_MS = 5000;

interface Base {
  doc: NotebookDoc;
  updatedAt: string;
  version: number;
}

interface Setters {
  doc: (d: NotebookDoc) => void;
  status: (s: SaveStatus) => void;
  error: (e: string | null) => void;
  conflict: (nb: Notebook | null) => void;
}

const newer = (a: { updatedAt: string }, b: { updatedAt: string }) => Date.parse(a.updatedAt) > Date.parse(b.updatedAt);

/** Plain closures over refs, created once per notebook, so timers and async saves never see stale state. */
function createController(initial: Notebook, qc: QueryClient, set: Setters) {
  const id = initial.id;
  let doc = docOf(initial);
  let status: SaveStatus = 'saved';
  let conflict: Notebook | null = null;
  let base: Base = { doc, updatedAt: initial.updatedAt, version: initial.version };
  /** Bumped by every change of the local doc; `savedRev` is the revision the server has. */
  let rev = 0;
  let savedRev = 0;
  let inFlight: Promise<boolean> | null = null;
  let timer: number | undefined;

  const setStatus = (s: SaveStatus) => {
    status = s;
    set.status(s);
  };
  const setConflict = (nb: Notebook | null) => {
    conflict = nb;
    set.conflict(nb);
  };
  const replace = (d: NotebookDoc) => {
    doc = d;
    rev++;
    set.doc(d);
  };
  const rebase = (nb: Notebook, d: NotebookDoc = docOf(nb)) => {
    base = { doc: d, updatedAt: nb.updatedAt, version: nb.version };
  };
  /** Never replaces a newer cached version (a save response can arrive after someone else's save). */
  const cache = (nb: Notebook) => qc.setQueryData<Notebook>(nbKeys.one(id), (old) => (old && newer(old, nb) ? old : nb));
  const schedule = (ms = SAVE_DELAY_MS) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void flush(), ms);
  };

  /**
   * Takes in a newer version. Without local edits it simply replaces the doc; otherwise the edits are
   * merged onto it (and saved again), or the conflict is reported.
   */
  const absorb = (latest: Notebook, announce = false): boolean => {
    if (!newer(latest, base)) return true;
    const theirs = docOf(latest);
    cache(latest);
    if (rev === savedRev) {
      rebase(latest, theirs);
      if (!sameJson(theirs, doc)) replace(theirs);
      savedRev = rev;
      if (status !== 'saving') setStatus('saved');
      return true;
    }
    const merged = mergeDocs(base.doc, doc, theirs);
    if (!merged) {
      setConflict(latest);
      setStatus('conflict');
      return false;
    }
    rebase(latest, theirs);
    if (!sameJson(merged, doc)) replace(merged);
    if (sameJson(merged, theirs)) savedRev = rev;
    if (announce) toast.info(`Merged with ${latest.updatedBy?.name ?? 'someone else'}'s changes`, { description: 'You both edited this notebook; your edits were kept.' });
    return true;
  };

  /** One PUT: 'again' when there is more to send (edits made meanwhile, or a merge). */
  const saveOnce = async (): Promise<'done' | 'again' | 'failed'> => {
    if (status === 'conflict') return 'failed';
    if (rev === savedRev) return 'done';
    const sending = doc;
    const sendingRev = rev;
    setStatus('saving');
    try {
      const nb = await notebooksApi.save(id, sending, base.updatedAt, SESSION_ID);
      rebase(nb, sending);
      savedRev = sendingRev;
      cache(nb);
      set.error(null);
      const cached = qc.getQueryData<Notebook>(nbKeys.one(id));
      if (cached && newer(cached, base)) absorb(cached);
      return rev === savedRev ? 'done' : 'again';
    } catch (err) {
      if (err instanceof NotebookConflict) return absorb(err.latest, true) ? 'again' : 'failed';
      set.error(errorMessage(err));
      setStatus('error');
      // Network trouble and server errors retry by themselves; a rejected notebook waits for an edit.
      if (err instanceof ApiError && (err.status === 0 || err.status >= 500)) schedule(RETRY_DELAY_MS);
      return 'failed';
    }
  };

  /** Saves now. Resolves true once the server has the local doc. */
  const flush = async (): Promise<boolean> => {
    window.clearTimeout(timer);
    while (inFlight) await inFlight;
    const run = (async () => {
      for (let i = 0; i < 5; i++) {
        const r = await saveOnce();
        if (r === 'failed') return false;
        if (r === 'done') {
          setStatus('saved');
          return true;
        }
      }
      setStatus('pending');
      schedule();
      return false;
    })();
    inFlight = run;
    try {
      return await run;
    } finally {
      if (inFlight === run) inFlight = null;
    }
  };

  return {
    absorb,
    flush,
    update(fn: (d: NotebookDoc) => NotebookDoc) {
      const next = fn(doc);
      if (next === doc) return;
      replace(next);
      if (status === 'conflict') return;
      if (status !== 'saving') setStatus('pending');
      schedule();
    },
    /** Replaces local edits with this version (after a restore). */
    reset(nb: Notebook) {
      window.clearTimeout(timer);
      rebase(nb);
      replace(docOf(nb));
      savedRev = rev;
      cache(nb);
      setConflict(null);
      set.error(null);
      setStatus('saved');
    },
    resolveConflict(keep: 'mine' | 'theirs') {
      const latest = conflict;
      if (!latest) return;
      setConflict(null);
      rebase(latest);
      if (keep === 'theirs') {
        replace(docOf(latest));
        savedRev = rev;
        setStatus('saved');
      } else {
        setStatus('pending');
        void flush();
      }
    },
    /** Drops unsaved edits without sending them (the notebook was deleted). */
    discard() {
      window.clearTimeout(timer);
      savedRev = rev;
    },
    base: () => base,
    unsynced: () => rev !== savedRev,
    saving: () => inFlight !== null,
    /** On leaving the page: sends what is left (the request outlives the component). */
    dispose() {
      window.clearTimeout(timer);
      if (rev !== savedRev && status !== 'conflict') void flush();
    },
  };
}

export type NotebookController = ReturnType<typeof createController>;

export interface NotebookDocState {
  doc: NotebookDoc;
  status: SaveStatus;
  error: string | null;
  /** Someone else's version that could not be merged with the local edits. */
  conflict: Notebook | null;
  ctl: NotebookController;
}

export function useNotebookDoc(initial: Notebook): NotebookDocState {
  const qc = useQueryClient();
  const [doc, setDoc] = useState<NotebookDoc>(() => docOf(initial));
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Notebook | null>(null);
  const [ctl] = useState(() => createController(initial, qc, { doc: setDoc, status: setStatus, error: setError, conflict: setConflict }));

  useEffect(() => {
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (!ctl.unsynced()) return;
      void ctl.flush();
      e.preventDefault();
    };
    const hidden = () => {
      if (document.visibilityState === 'hidden' && ctl.unsynced()) void ctl.flush();
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('visibilitychange', hidden);
      ctl.dispose();
    };
  }, [ctl]);

  return { doc, status, error, conflict, ctl };
}
