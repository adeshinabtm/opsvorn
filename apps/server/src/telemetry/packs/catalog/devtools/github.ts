import { defineTile } from '../../build';

export default defineTile({
  id: 'github',
  name: 'GitHub',
  category: 'devtools',
  link: '/data-sources/devtools/github',
  description: 'GitHub Actions pipelines and tests in CI Visibility, deployments and DORA metrics, and every push, pull request and release on the change timeline.',
  overview: `Most incidents start with a change. Connected to GitHub, Opsvorn records pushes, pull requests, releases, deployments and GitHub Actions workflow runs: CI Visibility shows pipelines, jobs and flaky tests, Delivery computes DORA metrics from real deployments and real pages, and every change appears on dashboards, service pages and alerts next to the metrics it moved.

Open this tile to connect a repository or organisation (Data sources → Dev tools → GitHub). A workflow can also record each deployment through the deployments intake API, as below: it needs only an ingest key, and the deployment counts in DORA metrics like one from the webhook.`,
  logo: { monogram: 'GH', color: '#24292F' },
  keywords: ['github', 'github actions', 'ci', 'deployments', 'pull requests', 'dora', 'change tracking'],
  links: [{ label: 'Using secrets in GitHub Actions', url: 'https://docs.github.com/actions/security-for-github-actions/security-guides/using-secrets-in-github-actions' }],
  sources: [
    {
      kind: 'webhook',
      title: 'Record deployments from GitHub Actions',
      steps: [
        { title: 'Store an ingest key', body: 'Create an ingest key in Opsvorn and save it as the repository secret OPSVORN_INGEST_KEY.' },
        {
          title: 'Add a step after the deploy',
          body: 'Failed and cancelled deploys are recorded too, so change failure rate counts them. The deployment shows in Delivery, on the Events timeline and on the dashboards of the service.',
          snippet: {
            language: 'yaml',
            code: `      - name: Record the deployment in Opsvorn
        if: always()
        env:
          OPSVORN_INGEST_KEY: \${{ secrets.OPSVORN_INGEST_KEY }}
          RUN_URL: \${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}
          STATUS: \${{ job.status }}
        run: |
          curl -fsS -X POST "{{baseUrl}}/intake/v1/deployments" \\
            -H "Authorization: Bearer $OPSVORN_INGEST_KEY" \\
            -H "Content-Type: application/json" \\
            --data-binary @- <<EOF
          {"service": "checkout", "env": "production",
           "repository_url": "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY", "sha": "$GITHUB_SHA",
           "status": "$STATUS", "finished_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
           "url": "$RUN_URL", "author": "$GITHUB_ACTOR"}
          EOF`,
          },
        },
      ],
    },
  ],
});
