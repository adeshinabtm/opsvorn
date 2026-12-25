import { AWS_TEMPLATE_FILES } from './templates.generated';

export interface AwsTemplate {
  /** Path under deploy/aws. */
  name: string;
  /** Path under /api/v1/aws. */
  route: string;
  title: string;
  contentType: string;
}

const TERRAFORM_FILES = Object.keys(AWS_TEMPLATE_FILES)
  .filter((n) => n.startsWith('terraform/'))
  .map((n) => n.slice('terraform/'.length));

/** Files the setup wizard offers for download (the same as deploy/aws in the repository). */
export const AWS_TEMPLATES: readonly AwsTemplate[] = [
  { name: 'opsvorn-aws.yaml', route: 'cloudformation.yaml', title: 'CloudFormation template', contentType: 'text/yaml; charset=utf-8' },
  ...TERRAFORM_FILES.map((f) => ({ name: `terraform/${f}`, route: `terraform/${f}`, title: `Terraform module: ${f}`, contentType: 'text/plain; charset=utf-8' })),
  { name: 'opsvorn-aws-setup.sh', route: 'setup.sh', title: 'AWS CLI script', contentType: 'text/x-shellscript; charset=utf-8' },
];

export function awsTemplate(route: string): { template: AwsTemplate; body: string } | null {
  const template = AWS_TEMPLATES.find((t) => t.route === route);
  const body = template && AWS_TEMPLATE_FILES[template.name];
  return template && body !== undefined ? { template, body } : null;
}
