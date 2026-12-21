// Internal types of the posture engine: collected resources and rule definitions.
import type {
  FrameworkMap,
  PostureCondition,
  PostureEvidence,
  PostureProvider,
  PostureRemediation,
  PostureSeverity,
  RuleCategory,
} from '../../shared/posture';

/** A resource as produced by a collector (or the IaC normalizer), before it is stored. */
export interface CollectedResource {
  /** Unique within the account: ARN, self link, ARM id, k8s://cluster/kind/ns/name. */
  resourceId: string;
  type: string;
  name: string;
  region: string | null;
  tags: Record<string, string>;
  /** Normalized configuration. Never contains `name`, `region` or `tags` keys (those are added for evaluation). */
  config: Record<string, unknown>;
  relationships: Array<{ type: string; target: string }>;
  /** Config paths that could not be collected this time (an API area failed). Rules reading them
   * are skipped instead of reporting a false failure; the previous finding state is kept. */
  unknown?: string[];
}

export interface EvalEnv {
  now: number;
}

export interface EvalResult {
  pass: boolean;
  evidence: PostureEvidence[];
  message?: string;
}

/** What a rule sees: the stored resource fields. */
export interface RuleInput {
  type: string;
  name: string;
  region: string | null;
  tags: Record<string, string>;
  config: Record<string, unknown>;
}

export type Patch = Record<string, unknown> | ((now: number) => Record<string, unknown>);

export interface RuleDef {
  id: string;
  title: string;
  provider: PostureProvider;
  resourceType: string;
  severity: PostureSeverity;
  category: RuleCategory;
  /** One sentence describing what passes. */
  description: string;
  rationale: string;
  remediation: PostureRemediation;
  frameworks: FrameworkMap;
  /** Resources outside the scope are not evaluated. */
  scope?: PostureCondition;
  /** Declarative check: the resource passes when it holds. */
  condition?: PostureCondition;
  /** Programmatic check; return null when the rule does not apply. */
  evaluate?: (r: RuleInput, env: EvalEnv) => EvalResult | null;
  /** Patch over the resource type's compliant baseline that makes this rule fail (exercised by tests). */
  failPatch: Patch;
  /** Patch that brings the baseline into scope while still passing, when the baseline alone is out of scope. */
  passPatch?: Patch;
  /** Message template for failures; `{name}` is replaced. */
  message?: string;
  custom?: boolean;
  customId?: string;
  enabled?: boolean;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
