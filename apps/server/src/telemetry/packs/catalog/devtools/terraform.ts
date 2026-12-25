import { defineTile } from '../../build';

export default defineTile({
  id: 'terraform',
  name: 'Terraform',
  category: 'devtools',
  link: '/events',
  description: 'Record terraform apply runs, local or HCP Terraform CLI-driven, as infrastructure changes on the Opsvorn timeline next to the metrics and alerts they affect.',
  overview: `Infrastructure changes cause incidents too: a resized instance class, a security group rule, a new autoscaling limit. Posting each terraform apply to Opsvorn as an infrastructure change event puts it on the Events timeline and on dashboards, so responders see what changed without leaving the alert.

Add the step to the pipeline that runs terraform apply, whether Terraform runs in the pipeline or as a CLI-driven run in HCP Terraform (Terraform Cloud).`,
  logo: { monogram: 'Tf', color: '#7B42BC' },
  keywords: ['terraform', 'hcp terraform', 'terraform cloud', 'infrastructure as code', 'change tracking', 'iac'],
  links: [{ label: 'CLI-driven runs in HCP Terraform', url: 'https://developer.hashicorp.com/terraform/cloud-docs/run/cli' }],
  sources: [
    {
      kind: 'webhook',
      title: 'Record applies as change events',
      steps: [
        { title: 'Store an ingest key', body: 'Create an ingest key in Opsvorn and expose it to the pipeline as OPSVORN_INGEST_KEY.' },
        {
          title: 'Post an event after terraform apply',
          snippet: {
            language: 'bash',
            code: `terraform apply -auto-approve tfplan

curl -fsS -X POST "{{baseUrl}}/api/v1/events" \\
  -H "DD-API-KEY: $OPSVORN_INGEST_KEY" \\
  -H "Content-Type: application/json" \\
  --data-binary @- <<EOF
{"title": "terraform apply in $(basename "$PWD")", "kind": "infrastructure", "env": "production",
 "version": "$(git rev-parse --short HEAD)", "source": "terraform", "tags": ["stack:$(basename "$PWD")"]}
EOF`,
          },
        },
      ],
    },
  ],
});
