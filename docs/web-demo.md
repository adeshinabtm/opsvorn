# The web demo

https://opsvorn.com/demo is the real app without a server. Its answers are a recording of `pnpm demo`, so anyone can look around, open every page and follow the sample outage without installing anything.

For a demo with live data and everything editable, run `pnpm demo` from a checkout. The static demo also searches its recorded alerts, logs and events; logs and events say how many sample records were searched.

## How it works

1. `OPSVORN_DEMO_FREEZE=<minutes> pnpm demo` starts the sample workspace, lets it run for that many minutes after its history is in, then stops the feeds, the monitors and the clock (in Node and in the database). From then on the same question always gets the same answer. It prints `Frozen at`, the time and the ports of the small servers it checks.
2. `record:demo` opens every page of it in Chrome, clicks through tabs, menus and dialogs, and keeps each answer. It also reads every alert and a bounded sample of recent logs and events for search, including checkout, timeout and deploy examples. Changes are refused, so the data stays as it was. Answers that contain the name, user, folders or network address of the machine that recorded them stop the recording.
3. `build:demo` builds the app with `src/demo/main.ts` as its entry. It stops the browser's clock at the recorded time and answers the app's requests from the recording.

A question is matched by its method, path, parameters and body. Times in it may differ a little, because a chart asks for a slightly different range on a wider screen; the closest recorded answer is used. Alerts, log search/histogram/facets and event search are answered from a separate read-only corpus: every alert (including its detail), plus samples of logs and events. Counts and charts come from those same records. Questions outside the recorded corpus or unsupported by the demo still get a short explanation instead.

Visitors can acknowledge, resolve and comment on alerts, and update an incident, its tasks and its timeline. Those changes live in the page until it is reloaded (`src/demo/changes.ts`). Every other change is refused with a pointer to the install page.

## Making a new recording

Chrome and about 15 GB of free memory make this comfortable. It takes about an hour.

```bash
pnpm build                                   # the app that is recorded
pnpm --filter @opsvorn/server record:demo    # writes apps/web/demo/recording
pnpm --filter @opsvorn/web build:demo        # writes apps/web/demo/dist
pnpm build:site                              # includes the demo in the website
```

The recorder ends with two lists. “Refused” are changes a page tried to make while it was only being looked at, and “Errors” are answers that failed; both should be short and explainable.

To try a few pages only, start the frozen demo yourself, wait for its `Frozen at …` line and pass everything after those two words:

```bash
PORT=3310 OPSVORN_DEMO_FREEZE=7 pnpm demo
pnpm --filter @opsvorn/server record:demo --base http://localhost:3310 --at '1798183070924 50888=shop 50889=cache' --only '^/alerts'
```

That replaces the recording. To fill gaps instead, keep the frozen demo running after the long recording, write the pages that lacked an answer into a file, one address per line, and record them on top with `--add --pages <file>`.

The recording is not kept in Git. The static host needs one rule: every address below `/demo/` that is not a file answers with `/demo/index.html` (`vite.site.config.ts` writes it for Vercel).
