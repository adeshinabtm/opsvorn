# CSV over HTTP

A data source that reads a CSV file from any URL. Chart it as time series on dashboards or show it
as a table: handy for spreadsheet exports, cron job reports and legacy systems.

## What it adds

- **Data source "CSV file"** (`csv`). Add a *Plugin data* widget to a dashboard and pick it.

| Field | Meaning |
| --- | --- |
| CSV URL | Where the file lives. The first row holds the column names. |
| Delimiter | `comma` (default), `semicolon`, `tab` or `pipe`. |
| Time column | Set it to get one time series per numeric column; leave it empty for a table. |
| Value columns | Columns to chart (default: every numeric column). |
| Only rows inside the time range | On by default. |

## Settings

- **Cache (seconds)**, default 30. Dashboards refresh often; files are fetched at most this often
  (0 turns the cache off). The cache lives in the plugin's storage.

## Permissions

- **Network: any public host**, because the file is yours to choose.
- **Storage**: the download cache.
