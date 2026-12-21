# On-call clock

A dashboard panel with the local time of every place your on-call team works from, and who is inside
working hours right now. No code runs on the server: it is a UI-only plugin.

## What it adds

- **Panel "Team clocks"** (`clocks`): add a *Plugin panel* widget to a dashboard, or open it on the
  plugin page.

## Settings

- **Time zones**: IANA names, one clock each (default: Los Angeles, New York, London, Berlin,
  Kolkata and Tokyo).
- **Working hours start** and **end**: default 9 to 18.
- **12-hour clock**: off by default.

## Permissions

None. The panel runs in a sandboxed frame and only reads its settings.
