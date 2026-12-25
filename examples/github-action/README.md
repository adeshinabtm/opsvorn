# Opsvorn GitHub Action

Runs `opsvornctl` in GitHub Actions so that Opsvorn configuration
(monitors, services, on-call schedules, SLOs, status pages, dashboards…) is reviewed like code:

- **Every pull request** is validated offline (no secrets needed, so forks work too), then planned
  against your Opsvorn server. The plan is posted as a pull request comment that is updated on every
  push, and written to the job summary.
- **Pushes to the default branch** apply the configuration. Each resource is reported, and the
  run shows up in Opsvorn under **Config as code → Plans** with its commit, branch and author.

```text
### 📋 Opsvorn plan: 1 to create, 1 to update, 0 to delete

|   | Resource                      | Change             | File                          |
|---|-------------------------------|--------------------|-------------------------------|
| ➕ | Monitor/checkout-api-latency | create             | opsvorn/monitors/checkout.yaml #2 |
| ✏️ | Monitor/checkout-api-uptime  | update (1 field)   | opsvorn/monitors/checkout.yaml #1 |

▸ Changes            (a collapsed diff: "! failureThreshold: 2 → 3", …)
14 unchanged · commit 3f2a9c1d7b0e
```

## Setup

1. Create an API key in Opsvorn (**Profile → API keys**, in the user menu). Role `viewer` is enough for plans.
   `responder` can apply monitors, SLOs, maintenance windows and dashboards; the other kinds
   (users, schedules, escalation policies, services, channels, status pages, log pipelines, cloud
   accounts) and stored secrets need `admin`. `opsvornctl kinds` shows the role of each kind.
2. In the GitHub repository settings, add the secret `OPSVORN_TOKEN` and the variable `OPSVORN_URL`
   (for example `https://opsvorn.example.com`), plus a variable for every `envRef` your files use.
3. Add this action to the repository and commit it:

   ```sh
   mkdir -p .github/actions/opsvorn-config
   curl -fsSL "$OPSVORN_URL/install/gitops-action.tgz" | tar -xz -C .github/actions/opsvorn-config
   ```
4. Copy [`workflow.yml`](workflow.yml) to `.github/workflows/opsvorn.yml` and adjust the paths.

Secrets that resources need (Slack webhooks, PagerDuty keys…) never go into Git: store them once
with `opsvornctl secrets set NAME KEY=VALUE` and reference them with `secretRef`.

## Inputs

| Input | Default | Description |
|---|---|---|
| `path` | `opsvorn` | File or directory with the documents |
| `url` | `$OPSVORN_URL` | Opsvorn server address. Empty: pull requests are only validated |
| `token` | `$OPSVORN_TOKEN` | Opsvorn API key |
| `mode` | `auto` | `auto` plans on pull requests and applies on pushes to the default branch; or `validate`, `plan`, `apply` |
| `prune` | `false` | Delete resources this configuration manages that were removed from the files (only kinds the files contain) |
| `vars` | | `envRef` values, one `NAME=VALUE` per line (written to a private temporary file) |
| `comment` | `true` | Comment the plan on the pull request (one comment, updated on every push) |
| `github-token` | `github.token` | Token for the comment (`pull-requests: write`) |
| `save-plan` | `false` | Store pull request plans in Opsvorn so they can be approved and applied by id |
| `opsvornctl` | | Path to `opsvornctl.mjs` (default: downloaded from `url`) |
| `node-version` | | Install this Node.js version first; GitHub-hosted runners already have Node.js 20 |

## Outputs

| Output | Description |
|---|---|
| `mode` | `validate`, `plan` or `apply` |
| `changes` | `true` when the plan has changes, or when the apply changed something |
| `exit-code` | The opsvornctl exit code (plan: 0 no changes, 2 changes; 1 invalid or failed) |
| `summary-file` | Markdown file with the result |

## Security

- Inputs reach the script only through environment variables, so branch names, pull request
  titles and commit messages cannot inject shell code.
- Pull requests from forks get no secrets: the action validates offline, skips the plan with a
  warning, and still succeeds. Do not switch the workflow to `pull_request_target` to work around
  this; that would run untrusted files with your API key.
- Use a separate key for CI and give it the lowest role that works. Applies are recorded in the
  audit log with the key's name.
- Pull request plans are not stored by default. With `save-plan: true`, reviewers can approve a
  plan in Opsvorn and `opsvornctl apply --plan ID` applies exactly what was reviewed; changes that
  moved since are skipped.

## Without this action

The action is a thin wrapper around three commands, which work in any CI system:

```sh
node opsvornctl.mjs validate opsvorn/                                   # offline
node opsvornctl.mjs plan opsvorn/ -o markdown --out plan.md --detailed-exitcode --no-save
node opsvornctl.mjs apply opsvorn/ --yes --prune                        # on the main branch
```

`opsvornctl` reads `OPSVORN_URL` and `OPSVORN_TOKEN`, takes `envRef` values from `OPSVORN_VAR_<NAME>`
variables, and records `GITHUB_SHA` / `CI_COMMIT_SHA` and the branch with every plan. Download it from
your Opsvorn address:

```sh
curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/opsvornctl.mjs"
curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/schema.json"
```

### GitLab CI

```yaml
opsvorn:
  image: node:20-alpine
  variables:
    OPSVORN_VAR_CHECKOUT_API_URL: https://checkout.example.com/healthz
  before_script:
    - apk add --no-cache curl
    - curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/opsvornctl.mjs"
    - curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/schema.json"
  script:
    - node opsvornctl.mjs validate opsvorn/
    - |
      if [ "$CI_COMMIT_BRANCH" = "$CI_DEFAULT_BRANCH" ]; then
        node opsvornctl.mjs apply opsvorn/ --yes --prune
      else
        node opsvornctl.mjs plan opsvorn/ --detailed-exitcode --no-save || [ $? -eq 2 ]
      fi
  rules:
    - changes: [opsvorn/**/*]
```

Set `OPSVORN_URL` and a masked `OPSVORN_TOKEN` under **Settings → CI/CD → Variables**.

### Pull instead of push

Opsvorn can also pull the repository itself: add it under **Config as code → Sources** (a Git URL
and branch, polled or triggered by a push webhook). Use either the source or this action for a
given set of files, not both; resources remember which one manages them.
