# Statuspage components

Watches the components of a vendor's Atlassian Statuspage (your CDN, payment provider or cloud) as
monitors, and lists them on dashboards, so their outages show up next to yours.

## What it adds

- **Check type "Vendor status (Statuspage)"** (`component`): up while the component, or the whole
  page, is operational; partial and major outages are down, degraded performance is degraded.
  Maintenance is degraded unless you turn on *Treat maintenance as down*.
- **Data source "Statuspage components"** (`components`): a table of every component with its status
  and last update, optionally only the ones with issues.

Both take the **page**: the `<page>` in `https://<page>.statuspage.io`.

## Permissions

- **Network: `*.statuspage.io` only.**
