import { defineTile } from '../../build';

export default defineTile({
  id: 'jenkins',
  name: 'Jenkins',
  category: 'devtools',
  link: '/data-sources/devtools/jenkins',
  description: 'Jenkins builds in CI Visibility, and deployments on the change timeline and in DORA metrics, from the Notification plugin or a pipeline post step.',
  overview: `Opsvorn records Jenkins builds and deployments so changes line up with the metrics, traces and alerts they affect. Open this tile to connect the Notification plugin (Data sources → Dev tools → Jenkins): every build becomes a pipeline run, and builds of deploy jobs become deployments. A pipeline can also record a deployment itself through the deployments intake API, as below.`,
  logo: { monogram: 'Je', color: '#D24939' },
  keywords: ['jenkins', 'ci', 'jenkinsfile', 'pipelines', 'deployments', 'builds'],
  links: [{ label: 'Jenkins credentials binding', url: 'https://www.jenkins.io/doc/pipeline/steps/credentials-binding/' }],
  sources: [
    {
      kind: 'webhook',
      title: 'Record deployments from a Jenkinsfile',
      steps: [
        { title: 'Store an ingest key', body: 'Create an ingest key in Opsvorn and save it in Jenkins as a Secret text credential with the ID opsvorn-ingest-key.' },
        {
          title: 'Record the deployment when the pipeline succeeds',
          snippet: {
            language: 'groovy',
            code: `post {
  success {
    withCredentials([string(credentialsId: 'opsvorn-ingest-key', variable: 'OPSVORN_INGEST_KEY')]) {
      sh '''
cat > opsvorn-deployment.json <<EOF
{"service": "checkout", "env": "production", "repository_url": "$GIT_URL", "sha": "$GIT_COMMIT", "status": "success", "finished_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "url": "$BUILD_URL"}
EOF
curl -fsS -X POST "{{baseUrl}}/intake/v1/deployments" -H "Authorization: Bearer $OPSVORN_INGEST_KEY" -H "Content-Type: application/json" --data-binary @opsvorn-deployment.json
      '''
    }
  }
}`,
          },
        },
      ],
    },
  ],
});
