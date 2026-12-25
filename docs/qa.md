# Quality checks

What the project checks automatically, how to run it, and what it can't tell you.

## Run the checks

Install once with `pnpm install` and build with `pnpm build`. The tests need no other services: they use an embedded database and local stand-ins for mail, chat, phone and cloud APIs.

| Check | Command | What it covers |
| --- | --- | --- |
| Types | `pnpm typecheck` | Server, web app, SDKs and tools |
| Everything | `pnpm test` | All test files. Allow 10 to 20 minutes |
| One file | `pnpm --filter @opsvorn/server exec vitest run test/statuspage.test.ts` | The area you changed |
| API crawl | `pnpm --filter @opsvorn/server exec vitest run test/qa-api.test.ts` | Every route the server registers, called by an admin, a viewer and nobody |
| Golden paths | `pnpm --filter @opsvorn/server exec vitest run test/qa-flows.test.ts` | Journeys that cross areas, see below |
| Install | `pnpm smoke` | Starts the server, creates a workspace and runs a monitor |
| App in a browser | `cd apps/server && pnpm exec tsx scripts/qa-crawl.ts --serve --out /tmp/crawl` | Every page of the demo, as an admin and as a viewer |
| Keyboard and labels | The same with `--a11y` | Names, visible focus, skip link and dialogs of the most used pages |
| Website | `pnpm build:site && pnpm --filter @opsvorn/server exec tsx scripts/qa-site.ts` | Every page of the website on desktop and phone sizes |

Set `OPSVORN_TEST_WORKERS=2` on a machine with little memory. The browser checks use Chrome when it is installed, or else the Chromium that `pnpm --filter @opsvorn/server exec playwright-core install chromium` downloads.

## Golden paths

`test/qa-flows.test.ts` drives the public API and the real engine. Its targets are web servers on your own machine.

| Journey | What it proves |
| --- | --- |
| Monitor to status page | A site goes down, one alert opens and the person on call is paged. Acknowledging stops the escalation. An incident is declared, the public status page changes, and everything recovers when the site does. |
| Synthetic test to case | A failing two-step API test opens one alert and one case, and a passing run closes them. |
| Telemetry to monitors | Metrics, logs and traces arrive, monitors on them page the right service, and a dashboard shows them to a viewer. |
| SLO to page | A service that burns its error budget pages once, not on every evaluation. |

## The API crawl

- **As an admin**, no `GET` may time out, return a 5xx or send JSON that doesn't parse.
- **Signed out**, every route must answer 401 unless it is on the list of public routes in the test, with its reason.
- **As a viewer**, every write must be refused unless it changes only the viewer's own profile, or only reads.
- **API areas:** each route must belong to an area, so custom roles and scoped keys can be given access to it. A new route fails this check until it is added in `apps/server/src/shared/platform.ts`.

## The browser crawl

The crawl starts from every sidebar entry, follows the links on each page and opens each kind of page once. It fails a page for script errors, failed requests, error panels, content that is wider than the window, text squeezed to nothing, and buttons a viewer can press but not use. `--width 390 --depth 0` checks phone size.

It writes a summary, a JSON file and a screenshot of each page. Look at the screenshots: a crawl can't tell you that a page is confusing.

## What the checks can't tell you

- **Other companies' services.** Phone, SMS, chat and cloud tests run against simulators that follow the published APIs. They don't prove that your account, number or permissions are set up correctly. Use the **Send test** button on each channel.
- **Buttons nobody scripted.** The crawl doesn't submit forms. Journeys that matter need their own test.
- **Your load.** Use [`scripts/bench-intake.ts`](../apps/server/scripts/bench-intake.ts) to measure intake and queries on your own hardware.
- **Windows.** The Windows agent's script is checked for syntax but doesn't run in these tests.
