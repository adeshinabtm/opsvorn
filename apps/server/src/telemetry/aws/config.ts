// Settings and credentials of an AWS cloud account (validated by the cloud accounts API).
import { z } from 'zod';
import { AWS_DEFAULT_POLL_NAMESPACES, AWS_REGION_RE, type AwsAccountConfig } from '../../shared/aws';

const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalText = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blankToUndefined, schema.optional());
const unique = (list: string[]) => [...new Set(list)];

const zRegion = z.string().trim().regex(AWS_REGION_RE, 'must be an AWS region code such as us-east-1');
// CloudWatch namespaces: letters, digits and . - _ / # : and spaces.
const zNamespace = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[\w.\-/#: ]+$/, 'is not a CloudWatch namespace');
const zGlob = z.string().trim().min(1).max(255);

export const awsConfigSchema = z.object({
  regions: z.array(zRegion).min(1, 'Choose at least one region').max(40).default(['us-east-1']).transform(unique),
  polling: z.boolean().default(true),
  pollMetrics: z.boolean().default(true),
  collectResources: z.boolean().default(true),
  namespaces: z.array(zNamespace).max(200).default([...AWS_DEFAULT_POLL_NAMESPACES]).transform(unique),
  excludeNamespaces: z.array(zNamespace).max(200).default([]).transform(unique),
  metricFilters: z
    .record(zNamespace, z.object({ include: z.array(zGlob).max(200).optional(), exclude: z.array(zGlob).max(200).optional() }))
    .refine((r) => Object.keys(r).length <= 200, 'At most 200 namespaces')
    .default({}),
  periodSeconds: z.union([z.literal(60), z.literal(300)]).default(300),
  maxMetrics: z.number().int().min(1).max(100_000).default(5000),
  tagFilters: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(300)
        .regex(/^[^:\s][^:]*(:.*)?$/, 'must look like key:value'),
    )
    .max(50)
    .default([]),
  roleArn: optionalText(
    z
      .string()
      .trim()
      .regex(/^arn:aws(-cn|-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/, 'must be an IAM role ARN such as arn:aws:iam::123456789012:role/opsvorn'),
  ),
  roleExternalId: optionalText(
    z
      .string()
      .trim()
      .min(2)
      .max(1224)
      .regex(/^[\w+=,.@:/-]+$/, 'may only contain letters, digits and + = , . @ : / - _'),
  ),
  profile: optionalText(
    z
      .string()
      .trim()
      .max(128)
      .regex(/^[\w.@+-]+$/, 'is not a profile name'),
  ),
  endpointUrl: optionalText(
    z
      .string()
      .trim()
      .max(500)
      .regex(/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/, 'must be an http(s) URL without a query'),
  ),
});

export const awsSecretsSchema = z
  .object({
    accessKeyId: optionalText(
      z
        .string()
        .trim()
        .regex(/^\w{4,128}$/, 'is not an access key id'),
    ),
    secretAccessKey: optionalText(
      z
        .string()
        .trim()
        .min(1)
        .max(256)
        .regex(/^\S+$/, 'must not contain spaces'),
    ),
    sessionToken: optionalText(z.string().trim().min(1).max(10_000)),
  })
  .refine((s) => !s.accessKeyId === !s.secretAccessKey, {
    message: "Enter both the access key id and the secret access key, or neither to use the Opsvorn server's own AWS credentials",
  })
  .refine((s) => !s.sessionToken || s.accessKeyId, { message: 'A session token needs an access key id and secret access key' })
  .transform((s) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(s)) if (typeof v === 'string' && v) out[k] = v;
    return out;
  });

/** Normalized settings (defaults filled in); throws on invalid input. */
export function parseAwsConfig(raw: unknown): AwsAccountConfig {
  return awsConfigSchema.parse(raw ?? {}) as AwsAccountConfig;
}
