export const API_VERSION = 'opsvorn.com/v1';
/** Accepted in files written under the product's former name. */
export const FORMER_API_VERSION = 'vigil.dev/v1';
export const ID_ANNOTATION = 'opsvorn.com/id';
export const SECRET_PREFIX = '(secret:';

export interface ResourceMetadata {
  name: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

export interface ResourceDocument {
  apiVersion: string;
  kind: string;
  metadata: ResourceMetadata;
  spec: Record<string, unknown>;
}

/** A parsed document plus where it came from (for error messages). */
export interface SourcedDocument {
  doc: ResourceDocument;
  file?: string;
  index: number;
}

export interface DiffEntry {
  path: string;
  op: 'add' | 'remove' | 'replace';
  before?: unknown;
  after?: unknown;
  /** The values are secret markers, never secret values. */
  secret?: boolean;
}

export type ChangeAction = 'create' | 'update' | 'delete' | 'noop';

export interface PlanChange {
  kind: string;
  /** metadata.name (the binding name). */
  name: string;
  /** Display name of the resource. */
  display: string;
  action: ChangeAction;
  /** Takes over an existing resource that was not managed by code yet. */
  adopt?: boolean;
  /** Previous metadata.name when the document renames a resource managed by code. */
  renamedFrom?: string;
  /** Moves the resource from another Git source (or from manual applies) to this scope. */
  takeOver?: boolean;
  id: string | null;
  file?: string;
  index?: number;
  diff: DiffEntry[];
  liveHash: string | null;
  specHash: string | null;
  warnings: string[];
}

export interface PlanIssue {
  message: string;
  kind?: string;
  name?: string;
  file?: string;
  index?: number;
}

export interface PlanSummary {
  create: number;
  /** Existing resources that become managed by code (counted in update or noop too). */
  adopt: number;
  update: number;
  delete: number;
  noop: number;
  errors: number;
  warnings: number;
}

export interface PlanResult {
  changes: PlanChange[];
  errors: PlanIssue[];
  warnings: PlanIssue[];
  summary: PlanSummary;
  prune: boolean;
  pruneKinds: string[];
}

export interface ApplyItem {
  kind: string;
  name: string;
  action: ChangeAction;
  id: string | null;
  ok: boolean;
  error?: string;
  skipped?: string;
}

export type PlanStatus = 'planned' | 'pending_approval' | 'applying' | 'applied' | 'partial' | 'failed' | 'invalid' | 'noop' | 'discarded' | 'superseded';
