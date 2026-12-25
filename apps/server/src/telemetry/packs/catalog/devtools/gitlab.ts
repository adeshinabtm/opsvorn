import { defineTile } from '../../build';

export default defineTile({
  id: 'gitlab',
  name: 'GitLab',
  category: 'devtools',
  link: '/data-sources/devtools/gitlab',
  description: 'GitLab CI pipelines and tests in CI Visibility, environment deployments with DORA metrics, and merge requests on the change timeline.',
  overview: `Connected to GitLab, Opsvorn records pushes, merge requests, pipelines, jobs and environment deployments. CI Visibility shows pipeline durations, failures and flaky tests; Delivery computes DORA metrics from real deployments and real pages; and each deployment appears on dashboards, service pages and alerts.

Open this tile to connect a project or group webhook (Data sources → Dev tools → GitLab). Any pipeline can also record a deployment through the deployments intake API, as below; it counts in DORA metrics like one from the webhook.`,
  logo: { monogram: 'GL', color: '#FC6D26' },
  keywords: ['gitlab', 'gitlab ci', 'ci', 'merge requests', 'environments', 'deployments', 'dora'],
  links: [{ label: 'GitLab CI/CD variables', url: 'https://docs.gitlab.com/ci/variables/' }],
  sources: [
    {
      kind: 'webhook',
      title: 'Record deployments from GitLab CI',
      steps: [
        { title: 'Store an ingest key', body: 'Create an ingest key in Opsvorn and add it as the masked CI/CD variable OPSVORN_INGEST_KEY.' },
        {
          title: 'Add a job after the deploy',
          snippet: {
            language: 'yaml',
            code: `record-deployment:
  stage: .post
  image:
    name: curlimages/curl:latest
    entrypoint: [""]
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - |
      curl -fsS -X POST "{{baseUrl}}/intake/v1/deployments" \\
        -H "Authorization: Bearer $OPSVORN_INGEST_KEY" \\
        -H "Content-Type: application/json" \\
        --data-binary @- <<EOF
      {"service": "checkout", "env": "production", "repository_url": "$CI_PROJECT_URL",
       "sha": "$CI_COMMIT_SHA", "status": "success", "finished_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
       "url": "$CI_PIPELINE_URL", "author": "$GITLAB_USER_LOGIN"}
      EOF`,
          },
        },
      ],
    },
  ],
});
