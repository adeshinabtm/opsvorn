// Editor state: the draft with undo and redo, the selected component, and autosave with optimistic
// concurrency (a 409 means someone else saved; the author picks whose copy wins).
import type { AppDefinition, AppDetail } from '@shared/appbuilder';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../../lib/api';
import { toast } from '../../../lib/toast';
import { AB, appsApi, type AppMetaInput } from '../api';

export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict';

interface Doc {
  def: AppDefinition;
  past: AppDefinition[];
  future: AppDefinition[];
  /** Edits with the same key in quick succession (typing in one field) undo together. */
  key: string | null;
  at: number;
}

const HISTORY = 100;
const COALESCE_MS = 1500;
const SAVE_DELAY_MS = 900;

export function useEditor(initial: AppDetail) {
  const qc = useQueryClient();
  const id = initial.id;
  const [app, setApp] = useState(initial);
  const [doc, setDoc] = useState<Doc>(() => ({ def: initial.draft, past: [], future: [], key: null, at: 0 }));
  const [selected, setSelected] = useState<string | null>(null);
  const [savedDef, setSavedDef] = useState(initial.draft);
  const [phase, setPhase] = useState<'idle' | 'saving' | 'error' | 'conflict'>('idle');
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(initial.draft);
  const saved = useRef(initial.draft);
  const failed = useRef<AppDefinition | null>(null);
  const revision = useRef(initial.revision);
  const inflight = useRef<Promise<boolean> | null>(null);
  const conflict = useRef(false);

  useEffect(() => {
    latest.current = doc.def;
  }, [doc.def]);

  const apply = useCallback((fn: (d: AppDefinition) => AppDefinition, key?: string) => {
    setDoc((s) => {
      const def = fn(s.def);
      if (def === s.def) return s;
      const now = Date.now();
      const merge = Boolean(key) && key === s.key && now - s.at < COALESCE_MS;
      return { def, past: merge ? s.past : [...s.past, s.def].slice(-HISTORY), future: [], key: key ?? null, at: now };
    });
  }, []);

  const undo = useCallback(() => {
    setDoc((s) => (s.past.length ? { def: s.past.at(-1)!, past: s.past.slice(0, -1), future: [s.def, ...s.future], key: null, at: 0 } : s));
  }, []);
  const redo = useCallback(() => {
    setDoc((s) => (s.future.length ? { def: s.future[0]!, past: [...s.past, s.def], future: s.future.slice(1), key: null, at: 0 } : s));
  }, []);

  const accept = useCallback(
    (res: AppDetail, def: AppDefinition) => {
      revision.current = res.revision;
      saved.current = def;
      setSavedDef(def);
      setApp(res);
      qc.setQueryData([AB.one, id], res);
      void qc.invalidateQueries({ queryKey: [AB.list] });
    },
    [qc, id],
  );

  const fail = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 409) {
      conflict.current = true;
      setPhase('conflict');
    } else setPhase('error');
    setError(errorMessage(err));
  }, []);

  /** Saves the latest draft now; resolves false when it could not be saved. */
  const flush = useCallback(async (): Promise<boolean> => {
    while (inflight.current) await inflight.current;
    const def = latest.current;
    if (def === saved.current) return true;
    if (conflict.current) return false;
    const run = (async () => {
      setPhase('saving');
      try {
        accept(await appsApi.update(id, { revision: revision.current, draft: def }), def);
        failed.current = null;
        setPhase('idle');
        setError(null);
        return true;
      } catch (err) {
        failed.current = def;
        fail(err);
        return false;
      }
    })();
    inflight.current = run;
    try {
      return await run;
    } finally {
      if (inflight.current === run) inflight.current = null;
    }
  }, [id, accept, fail]);

  // Autosave shortly after the last edit; a failed draft waits for the next edit or a retry.
  useEffect(() => {
    if (doc.def === savedDef || phase === 'conflict' || doc.def === failed.current) return;
    const t = setTimeout(() => void flush(), SAVE_DELAY_MS);
    return () => clearTimeout(t);
  }, [doc.def, savedDef, phase, flush]);

  const status: SaveStatus = phase === 'conflict' || phase === 'saving' ? phase : phase === 'error' ? 'error' : doc.def !== savedDef ? 'dirty' : 'saved';

  useEffect(() => {
    if (status === 'saved') return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [status]);

  // Leaving the editor inside Opsvorn saves what is left.
  useEffect(
    () => () => {
      if (latest.current !== saved.current && !conflict.current) void flush();
    },
    [flush],
  );

  /** Saves the app's details (and any unsaved draft) at once. */
  const saveMeta = useCallback(
    async (meta: AppMetaInput): Promise<boolean> => {
      while (inflight.current) await inflight.current;
      if (conflict.current) return false;
      const def = latest.current;
      try {
        accept(await appsApi.update(id, { revision: revision.current, ...meta, ...(def !== saved.current ? { draft: def } : {}) }), def);
        failed.current = null;
        setPhase('idle');
        setError(null);
        return true;
      } catch (err) {
        fail(err);
        toast.error(errorMessage(err));
        return false;
      }
    },
    [id, accept, fail],
  );

  /** Conflict: keep this copy, replacing what the other person saved. */
  const overwrite = useCallback(async () => {
    try {
      const current = await appsApi.get(id);
      revision.current = current.revision;
      conflict.current = false;
      failed.current = null;
      setPhase('idle');
      setError(null);
      if (await flush()) toast.success('Saved your copy');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [id, flush]);

  return {
    app,
    setApp,
    def: doc.def,
    apply,
    undo,
    redo,
    canUndo: doc.past.length > 0,
    canRedo: doc.future.length > 0,
    selected,
    select: setSelected,
    status,
    error,
    flush,
    saveMeta,
    overwrite,
    revision: () => revision.current,
  };
}

export type EditorState = ReturnType<typeof useEditor>;
