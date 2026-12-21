// A sample Terraform plan (`terraform show -json plan.out`) for the demo, the docs and tests: a
// pull request that adds a partner export bucket, a bastion host and a reporting database.
const AWS = 'registry.terraform.io/hashicorp/aws';

interface PlannedResource {
  address: string;
  type: string;
  name: string;
  values: Record<string, unknown>;
  /** Attributes computed at apply time. */
  unknown?: Record<string, unknown>;
  /** Configuration references, e.g. `{ bucket: ['aws_s3_bucket.exports.id'] }`. */
  refs?: Record<string, string[]>;
}

const RESOURCES: PlannedResource[] = [
  {
    address: 'aws_s3_bucket.exports',
    type: 'aws_s3_bucket',
    name: 'exports',
    values: {
      bucket: 'acme-partner-exports',
      force_destroy: false,
      tags: { team: 'data-platform', service: 'exports', 'data-classification': 'pii', env: 'prod' },
    },
    unknown: { id: true, arn: true },
  },
  {
    address: 'aws_s3_bucket_public_access_block.exports',
    type: 'aws_s3_bucket_public_access_block',
    name: 'exports',
    values: { block_public_acls: false, block_public_policy: false, ignore_public_acls: false, restrict_public_buckets: false },
    unknown: { bucket: true },
    refs: { bucket: ['aws_s3_bucket.exports.id', 'aws_s3_bucket.exports'] },
  },
  {
    address: 'aws_s3_bucket_policy.exports',
    type: 'aws_s3_bucket_policy',
    name: 'exports',
    values: {
      policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [{ Sid: 'PartnerDownload', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::acme-partner-exports/*' }],
      }),
    },
    unknown: { bucket: true },
    refs: { bucket: ['aws_s3_bucket.exports.id', 'aws_s3_bucket.exports'] },
  },
  {
    address: 'aws_s3_bucket_versioning.exports',
    type: 'aws_s3_bucket_versioning',
    name: 'exports',
    values: { versioning_configuration: [{ status: 'Enabled', mfa_delete: 'Enabled' }] },
    unknown: { bucket: true },
    refs: { bucket: ['aws_s3_bucket.exports.id', 'aws_s3_bucket.exports'] },
  },
  {
    address: 'aws_s3_bucket_server_side_encryption_configuration.exports',
    type: 'aws_s3_bucket_server_side_encryption_configuration',
    name: 'exports',
    values: {
      rule: [
        {
          bucket_key_enabled: true,
          apply_server_side_encryption_by_default: [{ sse_algorithm: 'aws:kms', kms_master_key_id: 'arn:aws:kms:us-east-1:111122223333:key/4f8e2a1c-7b3d-4e5f-9a0b-1c2d3e4f5a6b' }],
        },
      ],
    },
    unknown: { bucket: true },
    refs: { bucket: ['aws_s3_bucket.exports.id', 'aws_s3_bucket.exports'] },
  },
  {
    address: 'aws_s3_bucket_logging.exports',
    type: 'aws_s3_bucket_logging',
    name: 'exports',
    values: { target_bucket: 'acme-access-logs', target_prefix: 'exports/' },
    unknown: { bucket: true },
    refs: { bucket: ['aws_s3_bucket.exports.id', 'aws_s3_bucket.exports'] },
  },
  {
    address: 'aws_security_group.bastion',
    type: 'aws_security_group',
    name: 'bastion',
    values: {
      name: 'bastion-ssh',
      description: 'SSH to the bastion host',
      vpc_id: 'vpc-0a1b2c3d4e5f60718',
      ingress: [
        {
          cidr_blocks: ['0.0.0.0/0'],
          description: 'SSH from anywhere',
          from_port: 22,
          to_port: 22,
          protocol: 'tcp',
          ipv6_cidr_blocks: [],
          prefix_list_ids: [],
          security_groups: [],
          self: false,
        },
      ],
      egress: [
        {
          cidr_blocks: ['0.0.0.0/0'],
          description: '',
          from_port: 0,
          to_port: 0,
          protocol: '-1',
          ipv6_cidr_blocks: [],
          prefix_list_ids: [],
          security_groups: [],
          self: false,
        },
      ],
      tags: { team: 'platform', env: 'prod' },
    },
    unknown: { id: true, arn: true },
  },
  {
    address: 'aws_instance.bastion',
    type: 'aws_instance',
    name: 'bastion',
    values: {
      ami: 'ami-0c7217cdde317cfec',
      instance_type: 't3.micro',
      associate_public_ip_address: true,
      iam_instance_profile: 'bastion-ssm',
      monitoring: true,
      ebs_optimized: true,
      metadata_options: [{ http_endpoint: 'enabled', http_tokens: 'required', http_put_response_hop_limit: 1 }],
      root_block_device: [{ encrypted: true, volume_size: 20 }],
      tags: { Name: 'bastion', team: 'platform', env: 'prod' },
    },
    unknown: { id: true, arn: true, public_ip: true, vpc_security_group_ids: true },
    refs: { vpc_security_group_ids: ['aws_security_group.bastion.id', 'aws_security_group.bastion'] },
  },
  {
    address: 'aws_db_instance.reports',
    type: 'aws_db_instance',
    name: 'reports',
    values: {
      identifier: 'reports-db',
      engine: 'postgres',
      engine_version: '15.5',
      instance_class: 'db.t3.medium',
      allocated_storage: 100,
      publicly_accessible: false,
      storage_encrypted: false,
      backup_retention_period: 7,
      multi_az: true,
      deletion_protection: true,
      auto_minor_version_upgrade: true,
      iam_database_authentication_enabled: true,
      tags: { team: 'data-platform', service: 'reports', env: 'prod' },
    },
    unknown: { id: true, arn: true, endpoint: true, kms_key_id: true },
  },
];

function expressions(r: PlannedResource): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r.values)) if (typeof v !== 'object' || v === null) out[k] = { constant_value: v };
  for (const [k, refs] of Object.entries(r.refs ?? {})) out[k] = { references: refs };
  return out;
}

/** The sample plan as `terraform show -json` prints it. */
export function demoTerraformPlan(): Record<string, unknown> {
  return {
    format_version: '1.2',
    terraform_version: '1.7.5',
    planned_values: {
      root_module: {
        resources: RESOURCES.map((r) => ({
          address: r.address,
          mode: 'managed',
          type: r.type,
          name: r.name,
          provider_name: AWS,
          schema_version: 0,
          values: r.values,
          sensitive_values: {},
        })),
      },
    },
    resource_changes: RESOURCES.map((r) => ({
      address: r.address,
      mode: 'managed',
      type: r.type,
      name: r.name,
      provider_name: AWS,
      change: { actions: ['create'], before: null, after: r.values, after_unknown: r.unknown ?? {}, before_sensitive: false, after_sensitive: {} },
    })),
    configuration: {
      provider_config: { aws: { name: 'aws', full_name: AWS, expressions: { region: { constant_value: 'us-east-1' } } } },
      root_module: {
        resources: RESOURCES.map((r) => ({ address: r.address, mode: 'managed', type: r.type, name: r.name, provider_config_key: 'aws', expressions: expressions(r) })),
      },
    },
  };
}

export const DEMO_IAC_SOURCE = { repo: 'acme/infrastructure', branch: 'feature/partner-exports', pullRequest: '482', commit: '9f2c4e1', ci: 'github-actions' };
