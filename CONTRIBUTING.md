# Contributing to Opsvorn

Bug reports, fixes, new integrations and better docs are all welcome.

## Before you start

- **Bugs:** search the [issues](https://github.com/adeshinabtm/opsvorn/issues) first. Include the version (the help menu shows it), what you did, what you expected and what happened.
- **Features:** open an issue before writing a large change, so we can agree on the approach.
- **Security problems:** don't open an issue. Follow [SECURITY.md](SECURITY.md).

## Set up

You need Node.js 20.19 or later and [pnpm](https://pnpm.io) 10. PostgreSQL is optional: without `DATABASE_URL`, Opsvorn uses an embedded database.

```bash
git clone https://github.com/adeshinabtm/opsvorn.git
cd opsvorn
pnpm install
pnpm demo        # a workspace full of sample data on http://localhost:3000
```

To work on the code, run `pnpm dev`. The API listens on port 3000 and the web app, with live reload, on port 5173.

| Path | What it is |
| --- | --- |
| `apps/server` | API, checks, alerting, paging, telemetry storage and the agent |
| `apps/web` | The web app and the public website |
| `packages/sdk-node`, `sdks/python` | SDKs |
| `tools` | `opsvornctl`, the plugin kit and the scanners |
| `deploy` | Docker, Kubernetes and cloud templates |
| `docs` | Documentation. Start with [ARCHITECTURE.md](docs/ARCHITECTURE.md) |

## Check your change

```bash
pnpm typecheck                                                          # needs about 5 GB of memory
pnpm --filter @opsvorn/server exec vitest run test/statuspage.test.ts   # one file
pnpm test                                                               # everything; takes a while
```

- Add a test that fails without your change.
- After editing `apps/server/src/db/schema.ts`, run `pnpm --filter @opsvorn/server db:generate --name what_changed` and commit the new migration. Never edit a migration that has been released.
- Update the page in `docs/` when behavior changes.
- Never put real credentials, customer data or personal data in code, tests or fixtures.

## Release

1. Set the new version everywhere: `pnpm --filter @opsvorn/server exec vitest run test/version.test.ts` names the places that still differ from `apps/server/src/version.ts`. In `CHANGELOG.md`, the section `## Unreleased` gets the version as its title and becomes the release notes.
2. When everything is green on `main`, push the tag, for example `v0.2.0`. The [release workflow](.github/workflows/release.yml) publishes the image, the Helm charts and the GitHub release.

## Pull requests

Keep a pull request to one change and explain why it is needed. By contributing, you agree that your work is licensed under the [Apache License 2.0](LICENSE) and you confirm that you have the right to submit it ([Developer Certificate of Origin](https://developercertificate.org)). Add the sign-off with `git commit -s`.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
