// Grouping: the fingerprint that decides which issue an event belongs to. The default matches APM
// error grouping (service + type + top in-app frames, or the message pattern and resource without a
// stack), so APM-reported errors keep their grouping. Clients can override it ("{{ default }}" keeps
// the default part) and fingerprint rules can regroup events matching glob patterns.
import { normalizeMessage } from '../traces/errors';
import type { ErrorFrame, NormalizedErrorEvent } from './types';
import { globMatch, sha1 } from './util';

export interface FingerprintRule {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  matchers: Array<{ field: string; pattern: string }>;
  fingerprint: string;
  title: string | null;
}

export const RULE_FIELDS = ['type', 'message', 'module', 'path', 'function', 'service', 'env', 'source', 'platform', 'level', 'resource', 'url', 'release', 'culprit'] as const;

export function isRuleField(field: string): boolean {
  return (RULE_FIELDS as readonly string[]).includes(field) || /^tag\.[\w.:-]{1,100}$/.test(field);
}

/** Top frames that identify the code path: up to five in-app frames, else the top three. */
export function groupingFrames(frames: ErrorFrame[]): ErrorFrame[] {
  const inApp = frames.filter((f) => f.inApp);
  return (inApp.length ? inApp : frames).slice(0, inApp.length ? 5 : 3);
}

/** Default group fingerprint (identical to the APM error fingerprint for the same error). */
export function defaultFingerprint(e: Pick<NormalizedErrorEvent, 'service' | 'errorType' | 'message' | 'frames' | 'resource'>): string {
  const top = groupingFrames(e.frames);
  const parts = top.length ? [e.service, e.errorType, ...top.map((f) => f.normalized)] : [e.service, e.errorType, normalizeMessage(e.message), e.resource ?? ''];
  return sha1(parts.join('\n')).slice(0, 24);
}

/** The frame that most likely caused the error: the top in-app frame, else the top frame. */
export function culpritFrame(frames: ErrorFrame[]): ErrorFrame | null {
  return frames.find((f) => f.inApp) ?? frames[0] ?? null;
}

function shortFile(file: string): string {
  const clean = file.replace(/^file:\/\//, '').replace(/[?#].*$/, '').replace(/:\d+(:\d+)?$/, '');
  return clean.split(/[\\/]/).filter(Boolean).slice(-3).join('/');
}

export function culpritOf(e: Pick<NormalizedErrorEvent, 'frames' | 'resource' | 'culprit'>): string | null {
  if (e.culprit) return e.culprit;
  const f = culpritFrame(e.frames);
  const fromFrame = f ? [f.mapped?.function ?? f.function, f.mapped?.file ?? f.file ? shortFile((f.mapped?.file ?? f.file)!) : null].filter(Boolean).join(' in ') : '';
  return (fromFrame || e.resource || null)?.slice(0, 300) ?? null;
}

/** Values of a rule field for an event (frame fields have one value per frame). */
export function fieldValues(e: NormalizedErrorEvent, field: string): string[] {
  switch (field) {
    case 'type':
      return [e.errorType];
    case 'message':
      return [e.message];
    case 'module':
      return e.frames.map((f) => f.module ?? '').filter(Boolean);
    case 'path':
      return e.frames.map((f) => f.mapped?.file ?? f.file ?? '').filter(Boolean);
    case 'function':
      return e.frames.map((f) => f.mapped?.function ?? f.function ?? '').filter(Boolean);
    case 'service':
      return [e.service];
    case 'env':
      return [e.env];
    case 'source':
      return [e.source];
    case 'platform':
      return e.platform ? [e.platform] : [];
    case 'level':
      return [e.level];
    case 'resource':
      return e.resource ? [e.resource] : [];
    case 'url':
      return e.url ? [e.url] : e.request?.url ? [e.request.url] : [];
    case 'release':
      return e.release ? [e.release] : [];
    case 'culprit': {
      const c = culpritOf(e);
      return c ? [c] : [];
    }
    default:
      if (field.startsWith('tag.')) {
        const v = e.tags[field.slice(4)];
        return v !== undefined ? [v] : [];
      }
      return [];
  }
}

export function ruleMatches(rule: Pick<FingerprintRule, 'matchers'>, e: NormalizedErrorEvent): boolean {
  if (!rule.matchers.length) return false;
  return rule.matchers.every((m) => fieldValues(e, m.field).some((v) => globMatch(m.pattern, v)));
}

/** Renders "{{ var }}" placeholders: default, type, message, service, env, function, module, path, resource, level, tag.<key>. */
export function renderTemplate(template: string, e: NormalizedErrorEvent, defaultKey: string): string {
  const top = culpritFrame(e.frames);
  return template.replace(/\{\{\s*([\w.:-]+)\s*\}\}/g, (_m, name: string) => {
    switch (name) {
      case 'default':
        return defaultKey;
      case 'type':
        return e.errorType;
      case 'message':
        return normalizeMessage(e.message);
      case 'service':
        return e.service;
      case 'env':
        return e.env;
      case 'function':
        return top?.mapped?.function ?? top?.function ?? '';
      case 'module':
        return top?.module ?? '';
      case 'path':
        return top?.mapped?.file ?? top?.file ?? '';
      case 'resource':
        return e.resource ?? '';
      case 'level':
        return e.level;
      default:
        return name.startsWith('tag.') ? (e.tags[name.slice(4)] ?? '') : '';
    }
  });
}

export interface Grouping {
  fingerprint: string;
  /** Fingerprint the default algorithm gives (kept for similar-issue suggestions). */
  defaultFingerprint: string;
  ruleId: string | null;
  title: string | null;
}

/** Decides an event's group: first matching fingerprint rule, else the client fingerprint, else the default. */
export function groupEvent(e: NormalizedErrorEvent, rules: FingerprintRule[]): Grouping {
  const def = e.groupKey ?? defaultFingerprint(e);
  for (const rule of rules) {
    if (!rule.enabled || !ruleMatches(rule, e)) continue;
    const key = renderTemplate(rule.fingerprint, e, def);
    return {
      fingerprint: sha1(['rule', e.service, key].join('\n')).slice(0, 24),
      defaultFingerprint: def,
      ruleId: rule.id,
      title: rule.title ? renderTemplate(rule.title, e, def).slice(0, 300) || null : null,
    };
  }
  if (e.clientFingerprint) {
    const parts = e.clientFingerprint.map((p) => (/^\{\{\s*default\s*\}\}$/.test(p) ? def : renderTemplate(p, e, def)));
    if (parts.length === 1 && parts[0] === def) return { fingerprint: def, defaultFingerprint: def, ruleId: null, title: null };
    return { fingerprint: sha1(['client', e.service, ...parts].join('\n')).slice(0, 24), defaultFingerprint: def, ruleId: null, title: null };
  }
  return { fingerprint: def, defaultFingerprint: def, ruleId: null, title: null };
}

/** "TypeError: Cannot read properties of undefined (reading 'price')" (like APM issue titles). */
export function titleOf(e: Pick<NormalizedErrorEvent, 'errorType' | 'message'>): string {
  const msg = e.message.split('\n', 1)[0]!.trim();
  const t = msg ? (msg.startsWith(`${e.errorType}:`) ? msg : `${e.errorType}: ${msg}`) : e.errorType;
  return t.slice(0, 300);
}

/** Jaccard similarity of two issues' grouping frames (0..1), used for "similar issues". */
export function frameSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}
