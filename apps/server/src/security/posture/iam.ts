// AWS IAM policy evaluation: enough of the policy language to answer "can this principal do X",
// detect administrators and privilege-escalation paths, and analyze trust and resource policies.
//
// Semantics follow the AWS evaluation logic for identity policies: an explicit Deny wins, then any
// Allow, otherwise implicit deny. Statements with a Condition block are treated as possibly
// applying: conditional Allows count (flagged), conditional Denies are ignored, which errs on the
// side of reporting risk.

export interface PolicyStatement {
  Sid?: string;
  Effect?: string;
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: string | string[];
  NotResource?: string | string[];
  Principal?: unknown;
  NotPrincipal?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}

export interface PolicyDocument {
  Version?: string;
  Statement?: PolicyStatement | PolicyStatement[];
}

/** Probe resource meaning "some resource": matches any statement that grants on anything other than self. */
export const ANY_RESOURCE = '\u0000any';

const arr = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

export function parsePolicy(doc: unknown): PolicyDocument | null {
  if (!doc) return null;
  if (typeof doc === 'string') {
    let text = doc;
    if (/%7B|%22/i.test(text.slice(0, 20))) {
      try {
        text = decodeURIComponent(text);
      } catch {
        return null;
      }
    }
    try {
      return parsePolicy(JSON.parse(text));
    } catch {
      return null;
    }
  }
  return typeof doc === 'object' ? (doc as PolicyDocument) : null;
}

export function statements(doc: PolicyDocument | null | undefined): PolicyStatement[] {
  if (!doc?.Statement) return [];
  return Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement];
}

const wildcardCache = new Map<string, RegExp>();
/** IAM wildcard match: `*` any run, `?` one character. */
export function wildcardMatch(pattern: string, value: string, caseInsensitive = false): boolean {
  if (pattern === '*') return true;
  const key = `${caseInsensitive ? 'i' : 's'}${pattern}`;
  let re = wildcardCache.get(key);
  if (!re) {
    const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    re = new RegExp(`^${body}$`, caseInsensitive ? 'is' : 's');
    if (wildcardCache.size > 2000) wildcardCache.clear();
    wildcardCache.set(key, re);
  }
  return re.test(value);
}

const actionMatches = (patterns: string[], action: string) => patterns.some((p) => wildcardMatch(p, action, true));

function resourceMatches(patterns: string[], resource: string): boolean {
  if (resource === ANY_RESOURCE) return patterns.some((p) => !/\$\{aws:(username|userid)\}/i.test(p));
  return patterns.some((p) => wildcardMatch(p, resource));
}

function statementCovers(st: PolicyStatement, action: string, resource: string): boolean {
  const actions = arr(st.Action);
  const notActions = arr(st.NotAction);
  if (st.Action !== undefined) {
    if (!actionMatches(actions, action)) return false;
  } else if (st.NotAction !== undefined) {
    if (actionMatches(notActions, action)) return false;
  } else return false;
  if (st.Resource !== undefined) return resourceMatches(arr(st.Resource), resource);
  if (st.NotResource !== undefined) {
    if (resource === ANY_RESOURCE) return !arr(st.NotResource).includes('*');
    return !arr(st.NotResource).some((p) => wildcardMatch(p, resource));
  }
  // Resource-based policies omit Resource only when it is implied; treat as matching.
  return true;
}

export type Decision = 'allow' | 'conditional-allow' | 'deny' | 'implicit-deny';

export function decide(docs: Array<PolicyDocument | null | undefined>, action: string, resource = '*'): Decision {
  let allow = 'implicit-deny' as Decision;
  for (const doc of docs) {
    for (const st of statements(doc)) {
      if (!statementCovers(st, action, resource)) continue;
      const effect = String(st.Effect ?? '').toLowerCase();
      const conditional = !!st.Condition && Object.keys(st.Condition).length > 0;
      if (effect === 'deny') {
        // Only an unconditional Deny that covers every resource blocks an "any resource" probe.
        if (conditional) continue;
        if (resource === ANY_RESOURCE && !(arr(st.Resource).includes('*') || st.Resource === undefined)) continue;
        return 'deny';
      }
      if (effect === 'allow') allow = conditional && allow !== 'allow' ? 'conditional-allow' : 'allow';
    }
  }
  return allow;
}

export const isAllowed = (docs: Array<PolicyDocument | null | undefined>, action: string, resource = ANY_RESOURCE): boolean => {
  const d = decide(docs, action, resource);
  return d === 'allow' || d === 'conditional-allow';
};

const PROBE = 'opsvornprobe:OpsvornProbeAction';

/** Full administrator: every action on every resource. */
export const isAdmin = (docs: Array<PolicyDocument | null | undefined>): boolean => isAllowed(docs, PROBE, '*');

/** Actions granted with a service-wide or global wildcard (`*`, `s3:*`). */
export function wildcardActions(docs: Array<PolicyDocument | null | undefined>): string[] {
  const out = new Set<string>();
  for (const doc of docs)
    for (const st of statements(doc)) {
      if (String(st.Effect ?? '').toLowerCase() !== 'allow') continue;
      for (const a of arr(st.Action)) if (a === '*' || a.endsWith(':*')) out.add(a);
      if (st.NotAction !== undefined) out.add(`NotAction:${arr(st.NotAction).join(',')}`);
    }
  return [...out];
}

/** Allow statements of a customer policy that grant `*` on `*`. */
export const grantsFullAdmin = (doc: PolicyDocument | null | undefined): boolean =>
  statements(doc).some(
    (st) => String(st.Effect ?? '').toLowerCase() === 'allow' && arr(st.Action).includes('*') && (st.Resource === undefined || arr(st.Resource).includes('*')),
  );

// ------------------------------------------------------------------------------------ privilege escalation

export interface EscalationPath {
  id: string;
  title: string;
  actions: string[];
}

/** Well-known IAM privilege-escalation techniques: any principal allowed every action in one entry can grant itself more access. */
export const ESCALATION_PATHS: EscalationPath[] = [
  { id: 'create-policy-version', title: 'Create a new default version of a managed policy', actions: ['iam:CreatePolicyVersion'] },
  { id: 'set-default-policy-version', title: 'Switch a managed policy to a more permissive version', actions: ['iam:SetDefaultPolicyVersion'] },
  { id: 'passrole-ec2', title: 'Launch an EC2 instance with a privileged role', actions: ['iam:PassRole', 'ec2:RunInstances'] },
  { id: 'create-access-key', title: "Create access keys for other users", actions: ['iam:CreateAccessKey'] },
  { id: 'create-login-profile', title: 'Set a console password for another user', actions: ['iam:CreateLoginProfile'] },
  { id: 'update-login-profile', title: "Reset another user's console password", actions: ['iam:UpdateLoginProfile'] },
  { id: 'attach-user-policy', title: 'Attach any managed policy to a user', actions: ['iam:AttachUserPolicy'] },
  { id: 'attach-group-policy', title: 'Attach any managed policy to a group', actions: ['iam:AttachGroupPolicy'] },
  { id: 'attach-role-policy', title: 'Attach any managed policy to an assumable role', actions: ['iam:AttachRolePolicy', 'sts:AssumeRole'] },
  { id: 'put-user-policy', title: 'Write an inline policy on a user', actions: ['iam:PutUserPolicy'] },
  { id: 'put-group-policy', title: 'Write an inline policy on a group', actions: ['iam:PutGroupPolicy'] },
  { id: 'put-role-policy', title: 'Write an inline policy on an assumable role', actions: ['iam:PutRolePolicy', 'sts:AssumeRole'] },
  { id: 'add-user-to-group', title: 'Add a user to a privileged group', actions: ['iam:AddUserToGroup'] },
  { id: 'update-assume-role-policy', title: "Rewrite a role's trust policy and assume it", actions: ['iam:UpdateAssumeRolePolicy', 'sts:AssumeRole'] },
  { id: 'passrole-lambda-invoke', title: 'Create and invoke a Lambda function with a privileged role', actions: ['iam:PassRole', 'lambda:CreateFunction', 'lambda:InvokeFunction'] },
  {
    id: 'passrole-lambda-event-source',
    title: 'Create a Lambda function with a privileged role triggered by an event source',
    actions: ['iam:PassRole', 'lambda:CreateFunction', 'lambda:CreateEventSourceMapping'],
  },
  { id: 'update-function-code', title: 'Replace the code of a Lambda function with a privileged role', actions: ['lambda:UpdateFunctionCode'] },
  { id: 'passrole-glue', title: 'Create a Glue development endpoint with a privileged role', actions: ['iam:PassRole', 'glue:CreateDevEndpoint'] },
  { id: 'update-glue-endpoint', title: 'Add an SSH key to an existing Glue development endpoint', actions: ['glue:UpdateDevEndpoint'] },
  { id: 'passrole-cloudformation', title: 'Create a CloudFormation stack with a privileged role', actions: ['iam:PassRole', 'cloudformation:CreateStack'] },
  {
    id: 'passrole-datapipeline',
    title: 'Create a Data Pipeline that runs commands with a privileged role',
    actions: ['iam:PassRole', 'datapipeline:CreatePipeline', 'datapipeline:PutPipelineDefinition'],
  },
  {
    id: 'passrole-sagemaker',
    title: 'Create a SageMaker notebook with a privileged role',
    actions: ['iam:PassRole', 'sagemaker:CreateNotebookInstance', 'sagemaker:CreatePresignedNotebookInstanceUrl'],
  },
  { id: 'passrole-codebuild', title: 'Create and start a CodeBuild project with a privileged role', actions: ['iam:PassRole', 'codebuild:CreateProject', 'codebuild:StartBuild'] },
  { id: 'passrole-ecs', title: 'Run an ECS task with a privileged role', actions: ['iam:PassRole', 'ecs:RegisterTaskDefinition', 'ecs:RunTask'] },
];

/** Escalation techniques available to a principal that is not already an administrator. */
export function escalationPaths(docs: Array<PolicyDocument | null | undefined>): EscalationPath[] {
  if (isAdmin(docs)) return [];
  return ESCALATION_PATHS.filter((p) => p.actions.every((a) => isAllowed(docs, a, ANY_RESOURCE)));
}

// ------------------------------------------------------------------------------------ trust & resource policies

/** Condition keys that restrict who can use a resource policy grant to Principal "*". */
const RESTRICTING_KEYS = [
  'aws:sourcearn',
  'aws:sourceaccount',
  'aws:sourceowner',
  'aws:sourcevpce',
  'aws:sourcevpc',
  'aws:principalorgid',
  'aws:principalorgpaths',
  'aws:principalaccount',
  'aws:principalarn',
  'aws:sourceip',
  'aws:userid',
  'aws:username',
  'kms:calleraccount',
  'kms:viaservice',
  'lambda:functionurlauthtype',
];

function hasRestrictingCondition(st: PolicyStatement): boolean {
  if (!st.Condition) return false;
  for (const block of Object.values(st.Condition)) {
    if (!block || typeof block !== 'object') continue;
    for (const key of Object.keys(block)) if (RESTRICTING_KEYS.includes(key.toLowerCase())) return true;
  }
  return false;
}

/** Principal values of a statement, normalized: `*`, account ids, ARNs, service names, federated providers. */
export function principals(p: unknown): { aws: string[]; service: string[]; federated: string[]; wildcard: boolean } {
  const out = { aws: [] as string[], service: [] as string[], federated: [] as string[], wildcard: false };
  if (p === '*') {
    out.wildcard = true;
    return out;
  }
  if (!p || typeof p !== 'object') return out;
  const obj = p as Record<string, unknown>;
  out.aws = arr(obj.AWS);
  out.service = arr(obj.Service);
  out.federated = arr(obj.Federated);
  if (out.aws.includes('*')) out.wildcard = true;
  return out;
}

export function accountOf(principal: string): string | null {
  if (/^\d{12}$/.test(principal)) return principal;
  const m = /^arn:aws[\w-]*:(?:iam|sts)::(\d{12}):/.exec(principal);
  return m ? m[1]! : null;
}

/** Statements of a resource policy that allow anonymous / any-account access. */
export function publicStatements(doc: PolicyDocument | null | undefined): PolicyStatement[] {
  return statements(doc).filter(
    (st) => String(st.Effect ?? '').toLowerCase() === 'allow' && principals(st.Principal).wildcard && !hasRestrictingCondition(st),
  );
}

export const isPublicPolicy = (doc: PolicyDocument | null | undefined): boolean => publicStatements(doc).length > 0;

/** Actions a public resource policy grants. */
export const publicActions = (doc: PolicyDocument | null | undefined): string[] => [...new Set(publicStatements(doc).flatMap((st) => arr(st.Action)))];

/** True when the policy denies requests made without TLS (aws:SecureTransport = false). */
export function deniesInsecureTransport(doc: PolicyDocument | null | undefined): boolean {
  return statements(doc).some((st) => {
    if (String(st.Effect ?? '').toLowerCase() !== 'deny') return false;
    const cond = st.Condition ?? {};
    for (const [op, block] of Object.entries(cond)) {
      if (!/^bool(ifexists)?$/i.test(op) || !block) continue;
      for (const [k, v] of Object.entries(block)) if (k.toLowerCase() === 'aws:securetransport' && arr(v).some((x) => x.toLowerCase() === 'false')) return true;
    }
    return false;
  });
}

/** Accounts outside `ownAccount` granted access by a resource policy. */
export function externalAccounts(doc: PolicyDocument | null | undefined, ownAccount: string | null): string[] {
  const out = new Set<string>();
  for (const st of statements(doc)) {
    if (String(st.Effect ?? '').toLowerCase() !== 'allow') continue;
    for (const p of principals(st.Principal).aws) {
      const acct = accountOf(p);
      if (acct && acct !== ownAccount) out.add(acct);
    }
  }
  return [...out];
}

export interface TrustAnalysis {
  /** Anyone (any AWS account) can assume the role without a restricting condition. */
  public: boolean;
  services: string[];
  federated: string[];
  crossAccount: Array<{ account: string; principal: string; externalId: boolean; mfa: boolean }>;
}

function conditionHasKey(st: PolicyStatement, key: string): boolean {
  for (const block of Object.values(st.Condition ?? {})) {
    if (block && typeof block === 'object' && Object.keys(block).some((k) => k.toLowerCase() === key)) return true;
  }
  return false;
}

export function analyzeTrust(doc: PolicyDocument | null | undefined, ownAccount: string | null): TrustAnalysis {
  const out: TrustAnalysis = { public: false, services: [], federated: [], crossAccount: [] };
  for (const st of statements(doc)) {
    if (String(st.Effect ?? '').toLowerCase() !== 'allow') continue;
    const p = principals(st.Principal);
    if (p.wildcard && !hasRestrictingCondition(st) && !conditionHasKey(st, 'sts:externalid')) out.public = true;
    out.services.push(...p.service);
    out.federated.push(...p.federated);
    for (const principal of p.aws) {
      const account = accountOf(principal);
      if (!account || account === ownAccount) continue;
      out.crossAccount.push({ account, principal, externalId: conditionHasKey(st, 'sts:externalid'), mfa: conditionHasKey(st, 'aws:multifactorauthpresent') });
    }
  }
  out.services = [...new Set(out.services)];
  out.federated = [...new Set(out.federated)];
  return out;
}
