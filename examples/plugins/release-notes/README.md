# Release notes

A timeline of what shipped, right next to your dashboards: releases published by CI or deploy
workflows, plus GitHub releases of the repositories you follow.

## What it adds

- **Workflow action "Publish release"** (`plugin.opsvorn.release-notes.publish`). Add it to a deploy
  workflow, or run it from the plugin page. Inputs: service, version, notes, link and author; it
  returns the release `id` and `publishedAt`.
- **Data source "Releases"** (`releases`): published releases, newest first, as a table. Filter by
  service and limit the count.
- **Panel "Release notes"** (`timeline`): the timeline as a dashboard widget and on the plugin page.

## Settings

- **GitHub repositories**: `owner/name` of public repositories whose releases also appear on the
  timeline.
- **Keep published releases for (days)**: default 90.

## Permissions

- **Network: `api.github.com` only**, for the repositories you follow.
- **Storage**: the published releases.
