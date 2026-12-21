// Get started guides for the dev tools pillar (webhooks, the GitHub Action and the deployment/CI
// intake API). guides.tsx spreads DEVTOOLS_GUIDES below its "devtools guides" marker. Only types come
// from there, so the two modules do not import each other at runtime.
import { Rocket, Webhook, Workflow } from 'lucide-react';
import type { GuideContext, Snippet, SourceGuide } from '../guides';
import { PROVIDER_VISUAL } from './meta';

const SHA = '9fceb02d0ae598e95dc970b74767f19372d61af8';

const connectUrl = (c: GuideContext, provider: string) => `${c.base}/data-sources/devtools/${provider}/connect`;

/** The two values the connect page shows, as shell variables the other snippets use. */
const webhookVars = (c: GuideContext, provider: string, label: string, secret = 'the secret shown there') =>
  `# Data sources → Dev tools → ${label} → Connect shows both values
WEBHOOK_URL='${c.base}/webhooks/${provider}/<token>'
WEBHOOK_SECRET='<${secret}>'`;

const hmacHex = `openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //'`;

const webhookEndpoints = (c: GuideContext, provider: string, label: string) => [
  { label: `Connect ${label}`, url: connectUrl(c, provider) },
  { label: 'Webhook URL format', url: `${c.base}/webhooks/${provider}/<token>` },
];

const deliveryNote = 'Every delivery, accepted or not, is listed with its outcome and reason on the integration\u2019s Deliveries tab (Data sources → Dev tools). Its “Send test event” checks the secret and the mapping without storing anything.';

function githubSnippets(c: GuideContext): Snippet[] {
  const events = ['push', 'pull_request', 'deployment', 'deployment_status', 'release', 'workflow_run', 'workflow_job'];
  const hook = (path: string) => `${webhookVars(c, 'github', 'GitHub')}

gh api ${path} --method POST \\
  -f name=web -F active=true \\
  -f "config[url]=$WEBHOOK_URL" \\
  -f 'config[content_type]=json' \\
  -f "config[secret]=$WEBHOOK_SECRET" \\
${events.map((e) => `  -f 'events[]=${e}'`).join(' \\\n')}`;
  return [
    {
      label: 'Repository (gh)',
      hint: 'Creates the webhook on one repository with the GitHub CLI (needs admin access to the repository).',
      code: hook('repos/OWNER/REPO/hooks'),
    },
    {
      label: 'Organization (gh)',
      hint: 'One webhook for every repository of the organization. Needs an organization owner and the admin:org_hook scope (gh auth refresh -s admin:org_hook).',
      code: hook('orgs/ORG/hooks'),
    },
    {
      label: 'Signed test',
      hint: 'Sends a ping signed the way GitHub signs deliveries, to check the URL, the secret and any proxy in between.',
      code: `${webhookVars(c, 'github', 'GitHub')}

BODY='{"zen":"Design for failure.","hook_id":1,"repository":{"full_name":"OWNER/REPO","html_url":"https://github.com/OWNER/REPO"}}'
SIG="sha256=$(printf '%s' "$BODY" | ${hmacHex})"

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H 'X-GitHub-Event: ping' \\
  -H "X-GitHub-Delivery: test-$(date +%s)" \\
  -H "X-Hub-Signature-256: $SIG" \\
  --data-binary "$BODY"`,
    },
  ];
}

function gitlabSnippets(c: GuideContext): Snippet[] {
  const hook = (path: string, comment: string) => `${webhookVars(c, 'gitlab', 'GitLab', 'the secret token shown there')}
GITLAB=https://gitlab.com          # or your self-managed GitLab
${comment}

curl -X POST "$GITLAB/api/v4/${path}/hooks" \\
  -H "PRIVATE-TOKEN: $GITLAB_TOKEN" \\
  --data-urlencode "url=$WEBHOOK_URL" \\
  --data-urlencode "token=$WEBHOOK_SECRET" \\
  -d push_events=true -d tag_push_events=true -d merge_requests_events=true \\
  -d pipeline_events=true -d job_events=true -d deployment_events=true \\
  -d releases_events=true -d feature_flag_events=true -d enable_ssl_verification=true`;
  return [
    {
      label: 'Project (API)',
      hint: 'Creates the webhook with the GitLab API. GITLAB_TOKEN needs the api scope and the Maintainer role on the project.',
      code: hook('projects/$PROJECT', 'PROJECT=acme%2Fcheckout            # numeric id or URL-encoded path'),
    },
    {
      label: 'Group (API)',
      hint: 'Group webhooks cover every project in the group and its subgroups (GitLab Premium and Ultimate).',
      code: hook('groups/$GROUP', 'GROUP=acme                         # numeric id or URL-encoded path'),
    },
    {
      label: 'Test delivery',
      hint: 'Sends a push event with the secret token, the way GitLab does, and records its commit.',
      code: `${webhookVars(c, 'gitlab', 'GitLab', 'the secret token shown there')}

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H 'X-Gitlab-Event: Push Hook' \\
  -H "X-Gitlab-Token: $WEBHOOK_SECRET" \\
  -H "X-Gitlab-Event-UUID: test-$(date +%s)" \\
  --data-binary '{
    "object_kind": "push",
    "event_name": "push",
    "ref": "refs/heads/main",
    "before": "0000000000000000000000000000000000000000",
    "after": "${SHA}",
    "checkout_sha": "${SHA}",
    "user_name": "Opsvorn guide",
    "project": {"path_with_namespace": "acme/checkout", "web_url": "https://gitlab.com/acme/checkout", "default_branch": "main"},
    "commits": [{"id": "${SHA}", "message": "Test push from the Opsvorn guide", "timestamp": "'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'", "author": {"name": "Opsvorn guide"}}],
    "total_commits_count": 1
  }'`,
    },
  ];
}

function bitbucketSnippets(c: GuideContext): Snippet[] {
  const events = ['repo:push', 'repo:commit_status_created', 'repo:commit_status_updated', 'pullrequest:created', 'pullrequest:updated', 'pullrequest:fulfilled', 'pullrequest:rejected'];
  const hook = (path: string, comment: string, auth: string) => `${webhookVars(c, 'bitbucket', 'Bitbucket Cloud')}
${comment}

curl -X POST "https://api.bitbucket.org/2.0/${path}/hooks" \\
  ${auth} \\
  -H 'Content-Type: application/json' \\
  --data-binary @- <<EOF
{
  "description": "Opsvorn",
  "url": "$WEBHOOK_URL",
  "secret": "$WEBHOOK_SECRET",
  "active": true,
  "events": [${events.map((e) => `"${e}"`).join(', ')}]
}
EOF`;
  return [
    {
      label: 'Repository (API)',
      hint: 'Creates the webhook with the Bitbucket API. BITBUCKET_TOKEN is a repository access token with the webhook scope (Repository settings → Access tokens).',
      code: hook('repositories/$WORKSPACE/$REPO', 'WORKSPACE=acme REPO=checkout', '-H "Authorization: Bearer $BITBUCKET_TOKEN"'),
    },
    {
      label: 'Workspace (API)',
      hint: 'One webhook for every repository of the workspace. Needs a workspace admin: an Atlassian API token with the webhook scopes, sent with your Atlassian account e-mail.',
      code: hook('workspaces/$WORKSPACE', 'WORKSPACE=acme', '-u "$ATLASSIAN_EMAIL:$BITBUCKET_API_TOKEN"'),
    },
    {
      label: 'Pipelines deploy step',
      hint: 'Reports each deployment step to Opsvorn, since Bitbucket webhooks carry no deployments. Add VIGIL_INGEST_KEY as a secured repository variable; BITBUCKET_EXIT_CODE tells the after-script whether the deploy succeeded.',
      code: `pipelines:
  branches:
    main:
      - step:
          name: Deploy to production
          deployment: production
          script:
            - ./scripts/deploy.sh
          after-script:
            - >-
              printf '{"id":"%s-%s","service":"checkout","env":"%s","repository_url":"https://bitbucket.org/%s","sha":"%s","status":"%s","url":"https://bitbucket.org/%s/pipelines/results/%s"}'
              "$BITBUCKET_REPO_FULL_NAME" "$BITBUCKET_BUILD_NUMBER" "$BITBUCKET_DEPLOYMENT_ENVIRONMENT"
              "$BITBUCKET_REPO_FULL_NAME" "$BITBUCKET_COMMIT"
              "$([ "$BITBUCKET_EXIT_CODE" = 0 ] && echo success || echo failed)"
              "$BITBUCKET_REPO_FULL_NAME" "$BITBUCKET_BUILD_NUMBER" |
              curl -sS -X POST '${c.base}/intake/v1/deployments'
              -H "Authorization: Bearer $VIGIL_INGEST_KEY" -H 'Content-Type: application/json' --data-binary @-`,
    },
    {
      label: 'Signed test',
      hint: 'Sends a push signed the way Bitbucket signs deliveries (X-Hub-Signature, HMAC-SHA256 of the body) and records its commit.',
      code: `${webhookVars(c, 'bitbucket', 'Bitbucket Cloud')}

BODY='{
  "actor": {"display_name": "Opsvorn guide"},
  "repository": {"full_name": "acme/checkout", "name": "checkout", "links": {"html": {"href": "https://bitbucket.org/acme/checkout"}}},
  "push": {"changes": [{
    "new": {"type": "branch", "name": "main", "target": {"type": "commit", "hash": "${SHA}"}},
    "old": null, "created": true, "closed": false, "forced": false, "truncated": false,
    "commits": [{"hash": "${SHA}", "message": "Test push from the Opsvorn guide", "date": "'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'", "author": {"raw": "Opsvorn guide <guide@example.com>"}}]
  }]}
}'
SIG="sha256=$(printf '%s' "$BODY" | ${hmacHex})"

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H 'X-Event-Key: repo:push' \\
  -H "X-Request-UUID: test-$(date +%s)" \\
  -H "X-Hub-Signature: $SIG" \\
  --data-binary "$BODY"`,
    },
  ];
}

function actionsSnippets(c: GuideContext): Snippet[] {
  const withKey = `          url: ${c.base}
          key: \${{ secrets.VIGIL_INGEST_KEY }}`;
  return [
    {
      label: 'Set up',
      hint: 'Once per repository: copy the composite action from the Opsvorn repository and store the ingest key as a secret.',
      code: `# deploy/github-action in the Opsvorn repository holds the composite action (action.yml + vigil.sh)
mkdir -p .github/actions/vigil
cp path/to/vigil/deploy/github-action/action.yml path/to/vigil/deploy/github-action/vigil.sh .github/actions/vigil/
git add .github/actions/vigil && git commit -m "Add the Opsvorn action"

gh secret set VIGIL_INGEST_KEY --body '${c.key}'`,
    },
    {
      label: 'Deployments',
      hint: 'Marks the start and the result of a deploy job. Both steps share one deployment id, so Opsvorn records the duration; the final step runs even when the deploy fails.',
      code: `jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
      - name: Deployment started
        uses: ./.github/actions/vigil
        with:
${withKey}
          service: checkout
          env: production
          status: in_progress
      - name: Deploy
        run: ./scripts/deploy.sh
      - name: Deployment finished
        if: always()
        uses: ./.github/actions/vigil
        with:
${withKey}
          service: checkout
          env: production
          status: \${{ job.status }}`,
    },
    {
      label: 'Test results',
      hint: 'Uploads JUnit XML reports. With the GitHub webhook connected they attach to the workflow run and job in CI Visibility.',
      code: `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npx vitest run --reporter=junit --outputFile=reports/junit.xml
      - name: Upload test results to Opsvorn
        if: always()
        uses: ./.github/actions/vigil
        with:
${withKey}
          event: junit
          files: reports/**/*.xml
          service: checkout`,
    },
    {
      label: 'curl step',
      hint: 'Without the action: one step that posts the deployment with curl and jq (both are on GitHub-hosted runners).',
      code: `      - name: Report the deployment to Opsvorn
        if: always()
        env:
          VIGIL_KEY: \${{ secrets.VIGIL_INGEST_KEY }}
          STATUS: \${{ job.status }}
        run: |
          jq -n --arg repo "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" --arg sha "$GITHUB_SHA" \\
            --arg ref "$GITHUB_REF_NAME" --arg status "$STATUS" \\
            --arg url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \\
            '{service: "checkout", env: "production", repository_url: $repo, sha: $sha,
              ref: $ref, version: $sha[0:7], status: $status, url: $url}' |
          curl -sS -X POST "${c.base}/intake/v1/deployments" \\
            -H "Authorization: Bearer $VIGIL_KEY" \\
            -H 'Content-Type: application/json' --data-binary @-`,
    },
  ];
}

function apiSnippets(c: GuideContext): Snippet[] {
  const auth = `  -H "Authorization: Bearer ${c.key}" \\`;
  return [
    {
      label: 'Deployment',
      hint: 'Records a deployment of a service. Send "status": "in_progress" when it starts and the result when it ends with the same "id" to record its duration.',
      code: `curl -X POST "${c.base}/intake/v1/deployments" \\
${auth}
  -H 'Content-Type: application/json' \\
  -d '{
    "id": "checkout-1234",
    "service": "checkout",
    "env": "production",
    "version": "1.4.2",
    "repository_url": "https://github.com/acme/checkout",
    "sha": "${SHA}",
    "ref": "main",
    "status": "success",
    "url": "https://ci.example.com/deploys/1234",
    "author": "jane"
  }'`,
    },
    {
      label: 'Pipeline run',
      hint: 'Records a CI run with its jobs and steps for CI Visibility (timestamps are Unix seconds, milliseconds or RFC 3339).',
      code: `now=$(date +%s)
curl -X POST "${c.base}/intake/v1/ci/pipelines" \\
${auth}
  -H 'Content-Type: application/json' \\
  -d '{
    "repository_url": "https://github.com/acme/checkout",
    "pipeline": "build",
    "run_id": "1234",
    "branch": "main",
    "sha": "${SHA}",
    "status": "success",
    "started_at": '"$((now - 300))"',
    "finished_at": '"$now"',
    "jobs": [
      {"name": "unit tests", "stage": "test", "status": "success", "started_at": '"$((now - 300))"', "finished_at": '"$((now - 120))"',
       "steps": [{"name": "npm ci", "status": "success"}, {"name": "npm test", "status": "success"}]},
      {"name": "build image", "stage": "build", "status": "success", "started_at": '"$((now - 120))"', "finished_at": '"$now"'}
    ]
  }'`,
    },
    {
      label: 'JUnit XML',
      hint: 'Uploads a JUnit XML report. run_id and job attach the results to a run recorded by a webhook or the pipeline API.',
      code: `curl -X POST "${c.base}/intake/v1/ci/junit?repository_url=https://github.com/acme/checkout&run_id=1234&job=unit%20tests" \\
${auth}
  -H 'Content-Type: application/xml' \\
  --data-binary @reports/junit.xml`,
    },
  ];
}

function launchdarklySnippets(c: GuideContext): Snippet[] {
  const vars = `${webhookVars(c, 'launchdarkly', 'LaunchDarkly', 'the signing secret you paste there')}`;
  return [
    {
      label: 'Webhook (API)',
      hint: 'Creates a signed webhook limited to flag changes. LD_API_TOKEN needs the Writer role. Paste the secret it prints into the integration in Opsvorn.',
      code: `WEBHOOK_URL='${c.base}/webhooks/launchdarkly/<token>'   # from the connect page
WEBHOOK_SECRET="$(openssl rand -hex 32)"

curl -X POST https://app.launchdarkly.com/api/v2/webhooks \\
  -H "Authorization: $LD_API_TOKEN" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "name": "Opsvorn",
    "url": "'"$WEBHOOK_URL"'",
    "sign": true,
    "secret": "'"$WEBHOOK_SECRET"'",
    "on": true,
    "statements": [{"effect": "allow", "actions": ["*"], "resources": ["proj/*:env/*:flag/*"]}]
  }'
echo "Signing secret for Opsvorn: $WEBHOOK_SECRET"`,
    },
    {
      label: 'Signed test',
      hint: 'Sends a flag change signed like LaunchDarkly (X-LD-Signature), recorded as a change event.',
      code: `${vars}

BODY='{"_id":"guide-test-'"$(date +%s)"'","kind":"flag","name":"New checkout","date":'"$(date +%s)000"',
"titleVerb":"turned on the flag","member":{"email":"jane@example.com"},
"accesses":[{"action":"updateOn","resource":"proj/default:env/production:flag/new-checkout"}],
"currentVersion":{"key":"new-checkout","tags":["service:checkout"],"environments":{"production":{"on":true}}},
"previousVersion":{"key":"new-checkout","tags":["service:checkout"],"environments":{"production":{"on":false}}}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "X-LD-Signature: $(printf '%s' "$BODY" | ${hmacHex})" \\
  --data-binary "$BODY"`,
    },
  ];
}

function unleashSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'unleash', 'Unleash', 'the Authorization value shown there');
  return [
    {
      label: 'Webhook (API)',
      hint: 'Creates the webhook integration with the Unleash Admin API for all projects and environments (UNLEASH_TOKEN: an admin or personal access token).',
      code: `${vars}
UNLEASH=https://unleash.example.com

curl -X POST "$UNLEASH/api/admin/addons" \\
  -H "Authorization: $UNLEASH_TOKEN" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "provider": "webhook",
    "description": "Opsvorn change events",
    "enabled": true,
    "parameters": {"url": "'"$WEBHOOK_URL"'", "contentType": "application/json", "authorization": "'"$WEBHOOK_SECRET"'"},
    "events": ["feature-environment-enabled", "feature-environment-disabled", "feature-strategy-add",
               "feature-strategy-update", "feature-strategy-remove", "feature-created", "feature-archived"],
    "projects": ["*"],
    "environments": ["*"]
  }'`,
    },
    {
      label: 'Test delivery',
      hint: 'Sends a toggle event the way the webhook integration does (default body, Authorization header).',
      code: `${vars}

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: $WEBHOOK_SECRET" \\
  --data-binary '{
    "id": '"$(date +%s)"',
    "type": "feature-environment-enabled",
    "createdBy": "jane@example.com",
    "createdAt": "'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'",
    "featureName": "new-checkout",
    "project": "default",
    "environment": "production",
    "data": null, "preData": null,
    "tags": [{"type": "simple", "value": "service:checkout"}]
  }'`,
    },
  ];
}

function flagsmithSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'flagsmith', 'Flagsmith');
  return [
    {
      label: 'Webhook (API)',
      hint: 'Creates the webhook on one environment with the Flagsmith Admin API (repeat per environment). FLAGSMITH_API_KEY: an organisation API key.',
      code: `${vars}
FLAGSMITH=https://api.flagsmith.com      # or your self-hosted Flagsmith
ENVIRONMENT_KEY=<environment key>

curl -X POST "$FLAGSMITH/api/v1/environments/$ENVIRONMENT_KEY/webhooks/" \\
  -H "Authorization: Api-Key $FLAGSMITH_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"url": "'"$WEBHOOK_URL"'", "enabled": true, "secret": "'"$WEBHOOK_SECRET"'"}'`,
    },
    {
      label: 'Signed test',
      hint: 'Sends a flag update signed like Flagsmith (X-Flagsmith-Signature).',
      code: `${vars}

state() { echo '{"enabled":'"$1"',"environment":{"id":1,"name":"Production"},"feature":{"id":42,"name":"new_checkout","project":{"id":7,"name":"Shop"}}}'; }
BODY='{"event_type":"FLAG_UPDATED","data":{"changed_by":"jane@example.com","timestamp":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","new_state":'"$(state true)"',"previous_state":'"$(state false)"'}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "X-Flagsmith-Signature: $(printf '%s' "$BODY" | ${hmacHex})" \\
  --data-binary "$BODY"`,
    },
  ];
}

function argocdSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'argocd', 'Argo CD', 'the bearer token shown there');
  return [
    {
      label: 'Install',
      hint: 'Stores the URL and token in the notifications secret and merges the Opsvorn webhook service, template and triggers into argocd-notifications-cm (argocd-notifications ships with Argo CD 2.3 and later).',
      code: `${vars}

# deploy/argocd/vigil-notifications.yaml in the Opsvorn repository
cp path/to/vigil/deploy/argocd/vigil-notifications.yaml .

kubectl -n argocd patch secret argocd-notifications-secret --type merge \\
  -p '{"stringData":{"vigil-url":"'"$WEBHOOK_URL"'","vigil-token":"'"$WEBHOOK_SECRET"'"}}'
kubectl -n argocd patch configmap argocd-notifications-cm --patch-file vigil-notifications.yaml

# Optional: lets Opsvorn link each deployment to the application (merge with an existing "context" key)
kubectl -n argocd patch configmap argocd-notifications-cm --type merge \\
  -p '{"data":{"context":"argocdUrl: https://argocd.example.com\\n"}}'`,
    },
    {
      label: 'Subscribe an application',
      hint: 'Subscribes one application to the five vigil-* triggers and names its service and environment (otherwise Opsvorn infers them from the application name, sources and images). Put the same annotations in the Application manifest when Argo CD manages it.',
      code: `kubectl -n argocd annotate application checkout-prod \\
  notifications.argoproj.io/subscribe.vigil-sync-running.vigil= \\
  notifications.argoproj.io/subscribe.vigil-sync-succeeded.vigil= \\
  notifications.argoproj.io/subscribe.vigil-sync-failed.vigil= \\
  notifications.argoproj.io/subscribe.vigil-health-degraded.vigil= \\
  notifications.argoproj.io/subscribe.vigil-deployed.vigil= \\
  vigil.dev/service=checkout vigil.dev/env=production`,
    },
    {
      label: 'Test delivery',
      hint: 'Posts what the vigil-app template renders for a healthy sync, with the bearer token. Opsvorn records a successful deployment of checkout to production.',
      code: `${vars}

NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $WEBHOOK_SECRET" \\
  --data-binary '{
    "app": "checkout-prod", "namespace": "argocd", "project": "default",
    "service": "checkout", "env": "production", "version": "", "repository": "",
    "sources": [{"repoURL": "https://github.com/acme/checkout.git", "path": "deploy/prod", "targetRevision": "main"}],
    "revision": "${SHA}", "revisions": [],
    "syncStatus": "Synced", "health": "Healthy", "phase": "Succeeded",
    "message": "successfully synced (all tasks run)",
    "startedAt": "'"$NOW"'", "finishedAt": "'"$NOW"'", "initiatedBy": "", "automated": true,
    "images": ["ghcr.io/acme/checkout:1.4.2"],
    "destination": {"server": "https://kubernetes.default.svc", "namespace": "checkout"},
    "argocdUrl": "https://argocd.example.com"
  }'`,
    },
  ];
}

function fluxSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'flux', 'Flux', 'the HMAC token shown there');
  return [
    {
      label: 'Install',
      hint: 'Fills in the Secret of deploy/flux/vigil-provider.yaml and applies it with the generic-hmac Provider and an Alert for every Kustomization and HelmRelease in flux-system. Set env and cluster in the Alert first; repeat in each namespace that holds Flux objects to track.',
      code: `${vars}

# deploy/flux/vigil-provider.yaml in the Opsvorn repository
cp path/to/vigil/deploy/flux/vigil-provider.yaml .

sed -e "s#https://vigil.example.com/webhooks/flux/REPLACE_WITH_WEBHOOK_TOKEN#$WEBHOOK_URL#" \\
    -e "s#REPLACE_WITH_HMAC_TOKEN#$WEBHOOK_SECRET#" vigil-provider.yaml | kubectl apply -f -`,
    },
    {
      label: 'Per-object metadata',
      hint: 'Flux copies event.toolkit.fluxcd.io/ annotations into the events of the object, which overrides the service, environment, version or repository Opsvorn infers for it.',
      code: `apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: checkout
  namespace: flux-system
  annotations:
    event.toolkit.fluxcd.io/service: checkout
    event.toolkit.fluxcd.io/env: production
    event.toolkit.fluxcd.io/repository: https://github.com/acme/checkout
spec:
  interval: 10m
  path: ./deploy/production
  prune: true
  sourceRef:
    kind: GitRepository
    name: checkout`,
    },
    {
      label: 'Signed test',
      hint: 'Sends a Kustomization reconciliation signed like the generic-hmac provider (X-Signature: sha256=…). Opsvorn records it as a deployment of checkout.',
      code: `${vars}

BODY='{"involvedObject":{"apiVersion":"kustomize.toolkit.fluxcd.io/v1","kind":"Kustomization","name":"checkout","namespace":"flux-system"},
"severity":"info","timestamp":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","reason":"ReconciliationSucceeded",
"message":"Deployment/checkout/checkout configured","reportingController":"kustomize-controller",
"metadata":{"kustomize.toolkit.fluxcd.io/revision":"main@sha1:${SHA}","env":"production","repository":"https://github.com/acme/checkout"}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "X-Signature: sha256=$(printf '%s' "$BODY" | ${hmacHex})" \\
  --data-binary "$BODY"`,
    },
  ];
}

function jenkinsSnippets(c: GuideContext): Snippet[] {
  return [
    {
      label: 'Jenkinsfile',
      hint: 'Adds the Notification plugin endpoint from the Jenkinsfile (the same as Configure → Job Notifications). The webhook URL is kept as a Secret text credential so its token stays out of the repository.',
      code: `// Credentials → Secret text "vigil-webhook-url" = the webhook URL from
// Data sources → Dev tools → Jenkins → Connect
properties([
  [$class: 'HudsonNotificationProperty', endpoints: [[
    urlInfo: [urlType: 'SECRET', urlOrId: 'vigil-webhook-url'],
    protocol: 'HTTP', format: 'JSON', event: 'all', timeout: 30000, loglines: 0, retries: 2
  ]]]
])

pipeline {
  agent any
  parameters {
    // Optional: make deploy builds explicit deployments of a service
    string(name: 'VIGIL_SERVICE', defaultValue: 'checkout')
    string(name: 'VIGIL_ENV', defaultValue: 'production')
  }
  stages {
    stage('Deploy') {
      steps { sh './scripts/deploy.sh' }
    }
  }
}`,
    },
    {
      label: 'Deployment step',
      hint: 'Without the plugin: report the deployment from the pipeline itself with an ingest key (stored as the Secret text credential vigil-ingest-key). GIT_URL and GIT_COMMIT come from the Git plugin checkout.',
      code: `pipeline {
  agent any
  environment { VIGIL_URL = '${c.base}' }
  stages {
    stage('Deploy') {
      steps { sh './scripts/deploy.sh' }
    }
  }
  post {
    always {
      script {
        def result = currentBuild.currentResult
        env.VIGIL_STATUS = result == 'SUCCESS' ? 'success' : result == 'ABORTED' ? 'canceled' : 'failed'
      }
      withCredentials([string(credentialsId: 'vigil-ingest-key', variable: 'VIGIL_KEY')]) {
        sh '''
          printf '{"id":"%s","service":"checkout","env":"production","repository_url":"%s","sha":"%s","status":"%s","url":"%s"}' \\
            "$JOB_NAME-$BUILD_NUMBER" "$GIT_URL" "$GIT_COMMIT" "$VIGIL_STATUS" "$BUILD_URL" |
          curl -sS -X POST "$VIGIL_URL/intake/v1/deployments" \\
            -H "Authorization: Bearer $VIGIL_KEY" -H 'Content-Type: application/json' --data-binary @-
        '''
      }
    }
  }
}`,
    },
    {
      label: 'Test delivery',
      hint: 'Posts a COMPLETED build the way the Notification plugin does (JSON format), recorded as a pipeline run.',
      code: `WEBHOOK_URL='${c.base}/webhooks/jenkins/<token>'   # from the connect page
N=$(date +%s)

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  --data-binary '{
    "name": "checkout", "display_name": "checkout", "url": "job/checkout/",
    "build": {
      "full_url": "https://jenkins.example.com/job/checkout/'"$N"'/",
      "number": '"$N"', "phase": "COMPLETED", "status": "SUCCESS",
      "timestamp": '"$N"'000, "duration": 240000,
      "url": "job/checkout/'"$N"'/",
      "scm": {"url": "https://github.com/acme/checkout.git", "branch": "origin/main", "commit": "${SHA}", "culprits": ["jane"]},
      "parameters": {}
    }
  }'`,
    },
  ];
}

function circleciSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'circleci', 'CircleCI', 'the secret token shown there');
  return [
    {
      label: 'Webhook (API)',
      hint: 'Creates the project webhook with the CircleCI API v2 (or Project Settings → Webhooks → Add Webhook). CIRCLE_TOKEN: a personal API token; the project ID is on Project Settings → Overview.',
      code: `${vars}
PROJECT_ID=<project id>

curl -X POST https://circleci.com/api/v2/webhook \\
  -H "Circle-Token: $CIRCLE_TOKEN" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "name": "Opsvorn",
    "url": "'"$WEBHOOK_URL"'",
    "verify-tls": true,
    "signing-secret": "'"$WEBHOOK_SECRET"'",
    "events": ["workflow-completed", "job-completed"],
    "scope": {"id": "'"$PROJECT_ID"'", "type": "project"}
  }'`,
    },
    {
      label: 'Signed test',
      hint: 'Sends a workflow-completed event signed like CircleCI (circleci-signature: v1=…), recorded as a pipeline run of acme/checkout.',
      code: `${vars}

NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); ID=$(date +%s)
BODY='{"id":"guide-'"$ID"'","type":"workflow-completed","happened_at":"'"$NOW"'",
"project":{"name":"checkout","slug":"gh/acme/checkout"},"organization":{"name":"acme"},
"workflow":{"id":"guide-'"$ID"'","name":"build-and-test","status":"success","created_at":"'"$NOW"'","stopped_at":"'"$NOW"'"},
"pipeline":{"id":"guide-'"$ID"'","number":'"$ID"',"created_at":"'"$NOW"'","trigger":{"type":"webhook"},
"vcs":{"provider_name":"github","origin_repository_url":"https://github.com/acme/checkout","target_repository_url":"https://github.com/acme/checkout",
"revision":"${SHA}","branch":"main","commit":{"subject":"Test from the Opsvorn guide","author":{"name":"Opsvorn guide"}}}}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H 'circleci-event-type: workflow-completed' \\
  -H "circleci-signature: v1=$(printf '%s' "$BODY" | ${hmacHex})" \\
  --data-binary "$BODY"`,
    },
  ];
}

function buildkiteSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'buildkite', 'Buildkite', 'the token Buildkite generated, pasted there');
  return [
    {
      label: 'Deploy step',
      hint: 'Steps whose label or key contains "deploy" count as deployments. Build env (or meta-data service, env and version) makes the service, environment and version explicit.',
      code: `# .buildkite/pipeline.yml
env:
  VIGIL_SERVICE: checkout
steps:
  - label: ":test_tube: Test"
    command: npm test
  - wait
  - label: ":rocket: Deploy production"
    key: deploy-production
    branches: main
    command: ./scripts/deploy.sh
    env:
      VIGIL_ENV: production`,
    },
    {
      label: 'Signed test',
      hint: 'Sends build.finished signed like a Buildkite webhook with HMAC signatures (X-Buildkite-Signature), recorded as a pipeline run.',
      code: `${vars}

TS=$(date +%s); NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
BODY='{"event":"build.finished","build":{"id":"guide-'"$TS"'","number":'"$TS"',"state":"passed",
"web_url":"https://buildkite.com/acme/checkout/builds/'"$TS"'","commit":"${SHA}","branch":"main",
"message":"Test from the Opsvorn guide","source":"webhook","creator":{"name":"Opsvorn guide"},
"created_at":"'"$NOW"'","started_at":"'"$NOW"'","finished_at":"'"$NOW"'"},
"pipeline":{"name":"checkout","slug":"checkout","repository":"git@github.com:acme/checkout.git","default_branch":"main"},
"sender":{"name":"Opsvorn guide"}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H 'X-Buildkite-Event: build.finished' \\
  -H "X-Buildkite-Signature: timestamp=$TS,signature=$(printf '%s.%s' "$TS" "$BODY" | ${hmacHex})" \\
  --data-binary "$BODY"`,
    },
  ];
}

function growthbookSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'growthbook', 'GrowthBook', 'the ewhk_… signing secret you pasted there');
  return [
    {
      label: 'Signed test',
      hint: 'Sends feature.updated signed like a GrowthBook event webhook (X-GrowthBook-Signature), recorded as a flag change of checkout in production.',
      code: `${vars}

state() { echo '{"enabled":'"$1"',"defaultValue":"false","rules":[]}'; }
BODY='{"event":"feature.updated","object":"feature","api_version":"2024-07-31","created":'"$(date +%s)000"',
"data":{"object":{"id":"new-checkout","valueType":"boolean","defaultValue":"false","tags":["service:checkout"],
"dateUpdated":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","environments":{"production":'"$(state true)"'}},
"previous_attributes":{"environments":{"production":'"$(state false)"'}}},
"user":{"type":"dashboard","name":"Jane","email":"jane@example.com"}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "X-GrowthBook-Signature: $(printf '%s' "$BODY" | ${hmacHex})" \\
  --data-binary "$BODY"`,
    },
  ];
}

function configcatSnippets(c: GuideContext): Snippet[] {
  const vars = webhookVars(c, 'configcat', 'ConfigCat', 'the webhook signing key you pasted there');
  return [
    {
      label: 'Request body',
      hint: 'Paste as the HTTP request body of the ConfigCat webhook (HTTP method POST). ConfigCat fills in the ##…## variables; set "service" to the service the config belongs to.',
      code: `{
  "configName": "##ConfigName##",
  "configId": "##ConfigId##",
  "environmentName": "##EnvironmentName##",
  "environmentId": "##EnvironmentId##",
  "url": "##URL##",
  "changedBy": "##ChangedBy##",
  "changeDetails": ##ChangeDetails##,
  "service": "checkout"
}`,
    },
    {
      label: 'Signed test',
      hint: 'Sends a config change signed like ConfigCat (X-ConfigCat-Webhook-Signature-V1 over id, timestamp and body).',
      code: `${vars}

ID="guide-$(date +%s)"; TS=$(date +%s)
BODY='{"configName":"Main Config","environmentName":"Production","url":"https://app.configcat.com",
"changedBy":"Jane","changeDetails":[{"settingKey":"newCheckout","event":"changed","details":"newCheckout: false ➔ true"}],
"service":"checkout"}'
SIG=$(printf '%s%s%s' "$ID" "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -binary | base64)

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  -H "X-ConfigCat-Webhook-ID: $ID" \\
  -H "X-ConfigCat-Webhook-Timestamp: $TS" \\
  -H "X-ConfigCat-Webhook-Signature-V1: $SIG" \\
  --data-binary "$BODY"`,
    },
  ];
}

function splitSnippets(c: GuideContext): Snippet[] {
  return [
    {
      label: 'Test delivery',
      hint: 'Sends a kill of new_checkout in Production shaped like a Split audit-log webhook. Split does not sign its requests, so only the URL is needed; send the same body twice to see the duplicate.',
      code: `# Data sources → Dev tools → Split → Connect shows the webhook URL
WEBHOOK_URL='${c.base}/webhooks/split/<token>'

NOW=$(($(date +%s) * 1000))
BODY='{"name":"new_checkout","type":"split","changeNumber":'$NOW',"time":'$NOW',
"definition":"{\\"killed\\":true,\\"trafficType\\":{\\"name\\":\\"user\\"}}",
"description":"Killed new_checkout in environment Production","link":"https://app.split.io",
"environmentName":"Production","editor":"Jane Doe","schemaVersion":1,
"previous":{"name":"new_checkout","type":"split","changeNumber":1,"time":1,
"definition":"{\\"killed\\":false,\\"trafficType\\":{\\"name\\":\\"user\\"}}",
"environmentName":"Production","editor":"Jane Doe","schemaVersion":1,"previous":null}}'

curl -i -X POST "$WEBHOOK_URL" \\
  -H 'Content-Type: application/json' \\
  --data-binary "$BODY"`,
    },
  ];
}

/** DD_SITE for datadog-ci, which always sends to https://api.$DD_SITE. */
function ddSite(base: string): string {
  try {
    const u = new URL(base);
    const host = u.hostname.replace(/^api\./, '');
    return u.port ? `${host}:${u.port}` : host;
  } catch {
    return 'vigil.example.com';
  }
}

function datadogSnippets(c: GuideContext): Snippet[] {
  const auth = `  -H "DD-API-KEY: ${c.key}" \\`;
  return [
    {
      label: 'datadog-ci',
      hint: 'datadog-ci always sends to https://api.$DD_SITE, so Opsvorn (or a TLS proxy in front of it) must answer on a host named api.<domain> and DD_SITE is that <domain>. The ingest key takes the place of the Datadog API key.',
      code: `# Requests go to https://api.$DD_SITE/api/v2/dora/deployment
export DD_SITE=${ddSite(c.base)}
export DD_API_KEY='${c.key}'

DEPLOY_START=$(date +%s)
./scripts/deploy.sh
datadog-ci dora deployment --service checkout --env production --version 1.4.2 \\
  --started-at "$DEPLOY_START" --finished-at "$(date +%s)"`,
    },
    {
      label: 'DORA deployment',
      hint: 'The Datadog DORA deployment API with curl. Timestamps are Unix nanoseconds (seconds, milliseconds and RFC 3339 also work); git links the deployment to its commits for lead time.',
      code: `now_ns=$(($(date +%s) * 1000000000))
curl -X POST "${c.base}/api/v2/dora/deployment" \\
${auth}
  -H 'Content-Type: application/json' \\
  -d '{"data": {"attributes": {
    "id": "checkout-1234",
    "service": "checkout",
    "env": "production",
    "version": "1.4.2",
    "team": "payments",
    "started_at": '"$((now_ns - 120000000000))"',
    "finished_at": '"$now_ns"',
    "git": {"repository_url": "https://github.com/acme/checkout", "commit_sha": "${SHA}"},
    "custom_tags": ["region:eu-west-1"]
  }}}'`,
    },
    {
      label: 'DORA failure',
      hint: 'Reports an incident. Opsvorn marks the latest successful deployment of the services before started_at as failed (or the one with the given version or commit) and takes the recovery time from finished_at.',
      code: `now_ns=$(($(date +%s) * 1000000000))
curl -X POST "${c.base}/api/v2/dora/failure" \\
${auth}
  -H 'Content-Type: application/json' \\
  -d '{"data": {"attributes": {
    "id": "INC-42",
    "name": "Checkout errors",
    "severity": "SEV-2",
    "services": ["checkout"],
    "env": "production",
    "started_at": '"$((now_ns - 3000000000000))"',
    "finished_at": '"$now_ns"'
  }}}'`,
    },
    {
      label: 'CI pipeline',
      hint: 'The Datadog custom pipelines API: one event per pipeline, stage, job or step. Jobs and steps sent before their pipeline wait for it; the pipeline event (with git) completes the run in CI Visibility.',
      code: `NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
event() { printf '{"data":{"attributes":{"provider_name":"custom","resource":%s}}}' "$1"; }

event '{"level":"job","id":"1","name":"unit tests","pipeline_unique_id":"run-1234","pipeline_name":"build",
"start":"'"$NOW"'","end":"'"$NOW"'","status":"success","url":"https://ci.example.com/run-1234/1"}' |
curl -X POST "${c.base}/api/v2/ci/pipeline" \\
${auth}
  -H 'Content-Type: application/json' --data-binary @-

event '{"level":"pipeline","unique_id":"run-1234","name":"build","url":"https://ci.example.com/run-1234",
"start":"'"$NOW"'","end":"'"$NOW"'","status":"success","partial_retry":false,
"git":{"repository_url":"https://github.com/acme/checkout","sha":"${SHA}","branch":"main","author_name":"Jane"}}' |
curl -X POST "${c.base}/api/v2/ci/pipeline" \\
${auth}
  -H 'Content-Type: application/json' --data-binary @-`,
    },
  ];
}

export const DEVTOOLS_GUIDES: SourceGuide[] = [
  {
    id: 'github',
    group: 'api',
    label: 'GitHub',
    tagline: 'Commits, pull requests, deployments and Actions runs',
    icon: PROVIDER_VISUAL.github.icon,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A signed repository or organization webhook sends pushes, pull requests, deployments, releases and GitHub Actions runs to Opsvorn. They feed DORA metrics and the change timeline on Delivery, and CI Visibility with every workflow run, job and step (also as traces in APM).',
    notes: () => [
      'Connect GitHub first (Data sources → Dev tools → GitHub → Connect): Opsvorn creates the webhook URL and secret. No ingest key is involved.',
      'A repository maps to the service of the same name (acme/checkout → checkout) or to the service whose catalog entry names it. Map the others from the Delivery overview or with the integration\u2019s mapping rules.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'github', 'GitHub'),
    snippets: githubSnippets,
  },
  {
    id: 'gitlab',
    group: 'api',
    label: 'GitLab',
    tagline: 'Pushes, merge requests, pipelines and deployments',
    icon: PROVIDER_VISUAL.gitlab.icon,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A project or group webhook on gitlab.com or self-managed GitLab sends pushes, merge requests, pipelines with their jobs, deployments, releases and feature flag changes to Opsvorn, for DORA metrics, CI Visibility and the change timeline.',
    notes: () => [
      'Connect GitLab first (Data sources → Dev tools → GitLab → Connect) to get the webhook URL and secret token.',
      'Signing tokens (whsec_…, the webhook-signature header of GitLab 18.x) also work: paste one as the secret instead.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'gitlab', 'GitLab'),
    snippets: gitlabSnippets,
  },
  {
    id: 'bitbucket',
    group: 'api',
    label: 'Bitbucket Cloud',
    tagline: 'Pushes, pull requests and build statuses',
    icon: PROVIDER_VISUAL.bitbucket.icon,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A signed repository or workspace webhook sends pushes, pull requests and the build statuses of Bitbucket Pipelines and other CI tools to Opsvorn. They feed lead time and the change timeline on Delivery, and CI Visibility with one run per pipeline or build.',
    notes: () => [
      'Connect Bitbucket Cloud first (Data sources → Dev tools → Bitbucket Cloud → Connect): Opsvorn creates the webhook URL and secret. No ingest key is involved.',
      'Bitbucket webhooks carry no deployments: report them from the deploy step of your pipeline (the Pipelines deploy step tab), or connect your deploy tool.',
      'A push lists at most its five newest commits; older commits of a large push are not recorded.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'bitbucket', 'Bitbucket Cloud'),
    snippets: bitbucketSnippets,
  },
  {
    id: 'github-actions',
    group: 'api',
    label: 'GitHub Actions',
    tagline: 'Deployment markers and JUnit test results',
    icon: <Workflow />,
    signals: ['metrics'],
    source: 'devtools',
    usesIngestKey: true,
    intro:
      'A composite action (deploy/github-action in the Opsvorn repository) reports deployments from your deploy jobs and uploads JUnit XML test reports from test jobs. It complements the GitHub webhook: deployments get the exact service, version and duration, and test results attach to the workflow run.',
    notes: () => [
      'The action only needs bash and curl, so it also runs on self-hosted runners. With jq on the runner, deployments from push events carry their commits for lead time.',
      'By default a failed upload only prints a warning; set fail-on-error: true to fail the step instead.',
      'Without the GitHub webhook, deployments still count for DORA metrics; connect it for commits and CI Visibility.',
    ],
    endpoints: (c) => [
      { label: 'Deployments', url: `${c.base}/intake/v1/deployments` },
      { label: 'JUnit upload', url: `${c.base}/intake/v1/ci/junit` },
    ],
    snippets: actionsSnippets,
  },
  {
    id: 'deployments-api',
    group: 'api',
    label: 'Deployments and CI API',
    tagline: 'Deployments, pipeline runs and JUnit XML from any tool',
    icon: <Rocket />,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: true,
    intro:
      'Three JSON and XML endpoints for any deploy script or CI system: deployments for DORA metrics and the change timeline, pipeline runs with jobs and steps for CI Visibility, and JUnit XML reports for test results and flaky test detection.',
    notes: () => [
      'Authenticate with an ingest key (Authorization: Bearer, X-Vigil-Key or DD-API-KEY). Requests up to 10 MB (gzip accepted), 100 deployments per request.',
      'A deployment needs "service" or "repository_url". Statuses: success, failed, canceled, running, pending (and common synonyms such as failure or in_progress).',
      'Re-sending the same deployment "id" or pipeline "run_id" updates the record instead of adding another one.',
    ],
    endpoints: (c) => [
      { label: 'Deployments', url: `${c.base}/intake/v1/deployments` },
      { label: 'Pipelines', url: `${c.base}/intake/v1/ci/pipelines` },
      { label: 'JUnit XML', url: `${c.base}/intake/v1/ci/junit` },
    ],
    snippets: apiSnippets,
  },
  {
    id: 'jenkins',
    group: 'api',
    label: 'Jenkins',
    tagline: 'Builds and deploy jobs through the Notification plugin',
    icon: PROVIDER_VISUAL.jenkins.icon,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'The Jenkins Notification plugin posts every build phase (started, completed, finalized) as JSON. Opsvorn records the builds as pipeline runs in CI Visibility and builds of deploy jobs as deployments for DORA metrics.',
    notes: () => [
      'Connect Jenkins first (Data sources → Dev tools → Jenkins → Connect). The plugin cannot sign requests, so the secret token in the webhook URL authenticates: keep the URL in a credential.',
      'A build belongs to the repository it checks out (scm.url). Builds of jobs whose name contains "deploy" also count as deployments; the VIGIL_SERVICE, VIGIL_ENV and VIGIL_VERSION build parameters (or SERVICE, ENVIRONMENT and VERSION) make them explicit.',
      'The plugin payload has no stages or steps, so a run shows the build as a whole. Post stage detail with the pipeline API (Deployments and CI API) when you need it.',
      deliveryNote,
    ],
    endpoints: (c) => [{ label: 'Connect Jenkins', url: connectUrl(c, 'jenkins') }, { label: 'Webhook URL format', url: `${c.base}/webhooks/jenkins/<token>` }],
    snippets: jenkinsSnippets,
  },
  {
    id: 'circleci',
    group: 'api',
    label: 'CircleCI',
    tagline: 'Workflows, jobs and deploy jobs',
    icon: PROVIDER_VISUAL.circleci.icon,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A signed CircleCI project webhook sends workflow-completed and job-completed events. Workflows become pipeline runs with their jobs in CI Visibility; jobs whose name contains "deploy" become deployments for DORA metrics.',
    notes: () => [
      'Connect CircleCI first (Data sources → Dev tools → CircleCI → Connect): Opsvorn creates the webhook URL and the secret token.',
      'CircleCI only sends completion events, so runs appear when they finish and steps are not included.',
      'A deploy job name like deploy-production or deploy_staging gives the environment; map the repository to a service when its name differs.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'circleci', 'CircleCI'),
    snippets: circleciSnippets,
  },
  {
    id: 'buildkite',
    group: 'api',
    label: 'Buildkite',
    tagline: 'Builds, jobs and deploy steps',
    icon: PROVIDER_VISUAL.buildkite.icon,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A Buildkite webhook notification service sends build and job events. Builds become pipeline runs with their jobs in CI Visibility, and deploy steps become deployments for DORA metrics.',
    notes: () => [
      'Connect Buildkite first (Data sources → Dev tools → Buildkite → Connect), then add a Webhook notification service with the URL and paste the token Buildkite generates into the integration.',
      'Choose "Send the token as X-Buildkite-Signature" so the token is never sent in clear; the plain X-Buildkite-Token header also works.',
      'Tick build.running, build.finished, job.started and job.finished so runs show while they are in progress.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'buildkite', 'Buildkite'),
    snippets: buildkiteSnippets,
  },
  {
    id: 'argocd',
    group: 'api',
    label: 'Argo CD',
    tagline: 'Application syncs and health as deployments',
    icon: PROVIDER_VISUAL.argocd.icon,
    signals: ['metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'argocd-notifications posts the syncs of your Argo CD applications to Opsvorn. A running sync opens a deployment and the application turning Synced and Healthy completes it; a failed sync, or health turning Degraded within an hour, marks it failed. They feed DORA metrics and the change timeline on Delivery.',
    notes: () => [
      'Connect Argo CD first (Data sources → Dev tools → Argo CD → Connect): Opsvorn creates the webhook URL and the bearer token.',
      'deploy/argocd/vigil-notifications.yaml holds the webhook service, the vigil-app template and five triggers; it does not change the triggers you already have.',
      'Without vigil.dev/ annotations the service comes from the application name (checkout-prod → checkout), its sources and its images, and the environment from the name or the destination namespace.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'argocd', 'Argo CD'),
    snippets: argocdSnippets,
  },
  {
    id: 'flux',
    group: 'api',
    label: 'Flux',
    tagline: 'Kustomization and HelmRelease reconciliations',
    icon: PROVIDER_VISUAL.flux.icon,
    signals: ['metrics'],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A Flux notification-controller Provider of type generic-hmac forwards the events of your Kustomizations and HelmReleases. Opsvorn records each reconciliation that applies a new revision or chart version as a deployment, and error events as failed deployments.',
    notes: () => [
      'Connect Flux first (Data sources → Dev tools → Flux → Connect) for the webhook URL and the HMAC token.',
      'An Alert only watches objects in its own namespace: apply the file in every namespace that holds Kustomizations or HelmReleases you want to track.',
      'Re-applying the same revision updates the existing deployment instead of adding one. Other kinds (GitRepository, HelmChart…) are acknowledged and ignored.',
      deliveryNote,
    ],
    endpoints: (c) => webhookEndpoints(c, 'flux', 'Flux'),
    snippets: fluxSnippets,
  },
  {
    id: 'launchdarkly',
    group: 'api',
    label: 'LaunchDarkly',
    tagline: 'Flag toggles, targeting and rollout changes',
    icon: PROVIDER_VISUAL.launchdarkly.icon,
    signals: [],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A signed LaunchDarkly webhook sends flag changes from the audit log: toggles, targeting rules, rollouts and fallthrough changes per environment. They appear on the change timeline, on Delivery and next to incidents of the services the flags belong to.',
    notes: () => [
      'Connect LaunchDarkly first (Data sources → Dev tools → LaunchDarkly → Connect) for the webhook URL, then paste LaunchDarkly\u2019s signing secret into the integration.',
      'Tag flags with service:<name> (or add mapping rules on the integration) to attribute their changes to a service.',
      'Flag changes do not count as telemetry usage, so check the integration\u2019s Deliveries tab rather than the step below.',
    ],
    endpoints: (c) => webhookEndpoints(c, 'launchdarkly', 'LaunchDarkly'),
    snippets: launchdarklySnippets,
  },
  {
    id: 'unleash',
    group: 'api',
    label: 'Unleash',
    tagline: 'Toggles enabled, disabled and strategy changes',
    icon: PROVIDER_VISUAL.unleash.icon,
    signals: [],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'The Unleash webhook integration sends feature toggle events (enabled, disabled, strategy changes, created, archived) to Opsvorn as change events on the timeline, on Delivery and next to incidents.',
    notes: () => [
      'Connect Unleash first (Data sources → Dev tools → Unleash → Connect) for the webhook URL and the Authorization value.',
      'Tag toggles with a "service" tag (type service, value checkout) or a simple tag such as service:checkout to attribute them to a service.',
      'Flag changes do not count as telemetry usage, so check the integration\u2019s Deliveries tab rather than the step below.',
    ],
    endpoints: (c) => webhookEndpoints(c, 'unleash', 'Unleash'),
    snippets: unleashSnippets,
  },
  {
    id: 'flagsmith',
    group: 'api',
    label: 'Flagsmith',
    tagline: 'Flag state changes per environment',
    icon: PROVIDER_VISUAL.flagsmith.icon,
    signals: [],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'Flagsmith environment webhooks send every flag state change with its previous and new state, signed with your secret. Opsvorn records them as change events for the services the projects map to.',
    notes: () => [
      'Connect Flagsmith first (Data sources → Dev tools → Flagsmith → Connect), then add the webhook to each environment you want to follow.',
      'A Flagsmith project maps to the service of the same name; map other projects with the integration\u2019s mapping rules.',
      'Flag changes do not count as telemetry usage, so check the integration\u2019s Deliveries tab rather than the step below.',
    ],
    endpoints: (c) => webhookEndpoints(c, 'flagsmith', 'Flagsmith'),
    snippets: flagsmithSnippets,
  },
  {
    id: 'growthbook',
    group: 'api',
    label: 'GrowthBook',
    tagline: 'Feature changes per environment',
    icon: PROVIDER_VISUAL.growthbook.icon,
    signals: [],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'GrowthBook event webhooks send feature.created, feature.updated and feature.deleted with the attributes that changed. Opsvorn records a change event per environment whose state or rules changed, on the timeline, on Delivery and next to incidents.',
    notes: () => [
      'Connect GrowthBook first (Data sources → Dev tools → GrowthBook → Connect), add an event webhook (Settings → Webhooks) with the URL, then paste the ewhk_… signing secret GrowthBook shows into the integration.',
      'Both the JSON and the raw payload formats work, signed with X-GrowthBook-Signature or the Standard Webhooks headers.',
      'Tag features service:<name> to attribute their changes to a service. Flag changes do not count as telemetry usage, so check the integration\u2019s Deliveries tab rather than the step below.',
    ],
    endpoints: (c) => webhookEndpoints(c, 'growthbook', 'GrowthBook'),
    snippets: growthbookSnippets,
  },
  {
    id: 'configcat',
    group: 'api',
    label: 'ConfigCat',
    tagline: 'Config changes per environment',
    icon: PROVIDER_VISUAL.configcat.icon,
    signals: [],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'A ConfigCat webhook posts every config change in an environment with the settings that changed. Opsvorn records one change event per changed setting for the service named in the request body.',
    notes: () => [
      'Connect ConfigCat first (Data sources → Dev tools → ConfigCat → Connect), add a webhook for the config and environment with the request body below, and paste a webhook signing key into the integration.',
      'Leave ##ChangeNotes## out of the body: free text from the change dialog can break the JSON.',
      'Flag changes do not count as telemetry usage, so check the integration\u2019s Deliveries tab rather than the step below.',
    ],
    endpoints: (c) => webhookEndpoints(c, 'configcat', 'ConfigCat'),
    snippets: configcatSnippets,
  },
  {
    id: 'split',
    group: 'api',
    label: 'Split',
    tagline: 'Feature flag changes and kills (Harness FME)',
    icon: PROVIDER_VISUAL.split.icon,
    signals: [],
    source: 'devtools',
    usesIngestKey: false,
    intro:
      'Split\u2019s Outgoing webhook (Audit log) integration posts every feature flag change in the environments you pick, with the definition before and after. Opsvorn records each change as a change event; killing a flag is a warning, restoring it is an enable.',
    notes: () => [
      'Connect Split first (Data sources → Dev tools → Split → Connect), then Admin settings → Integrations → Marketplace → Outgoing webhook (Audit log) → Add: pick the project, tick the environments and paste the URL. Split cannot sign requests, so the secret token in the URL authenticates them: treat the URL as a secret.',
      'Split sends no tags, so attribute flags with the integration\u2019s service rules (globs on the flag name, such as checkout_* → checkout) or its default service. A flag named like a service is attributed to it.',
      'Split retries a failed delivery once with the same body; Opsvorn stores it once.',
      deliveryNote,
    ],
    endpoints: (c) => [{ label: 'Connect Split', url: connectUrl(c, 'split') }, { label: 'Webhook URL format', url: `${c.base}/webhooks/split/<token>` }],
    snippets: splitSnippets,
  },
  {
    id: 'datadog-ci',
    group: 'api',
    label: 'datadog-ci and Datadog CI/DORA API',
    tagline: 'DORA deployments and failures, custom CI pipelines',
    icon: <Webhook />,
    signals: ['spans', 'metrics'],
    source: 'devtools',
    usesIngestKey: true,
    intro:
      'Opsvorn answers the Datadog DORA metrics API (deployments and failures) and the custom CI pipelines API with the same request bodies and the DD-API-KEY header, so existing datadog-ci steps and scripts keep working with an Opsvorn ingest key.',
    notes: (c) => [
      `Send the requests to ${c.base}/api/v2/… with an ingest key in DD-API-KEY. Errors come back in the JSON:API format Datadog uses.`,
      'Failures (/api/v2/dora/failure, also /api/v2/dora/incident) mark the deployment that caused them as failed; services or a team from the service catalog choose the candidates.',
      'Not supported: datadog-ci junit upload (/api/v2/cireport; use the JUnit endpoint of the Deployments and CI API), pipeline tags and metrics, and git metadata uploads.',
      'Jobs and steps are kept in memory (6 hours) until their pipeline event arrives; steps that arrive after their job was stored are dropped.',
    ],
    endpoints: (c) => [
      { label: 'DORA deployments', url: `${c.base}/api/v2/dora/deployment` },
      { label: 'DORA failures', url: `${c.base}/api/v2/dora/failure` },
      { label: 'CI pipelines', url: `${c.base}/api/v2/ci/pipeline` },
    ],
    snippets: datadogSnippets,
  },
];
