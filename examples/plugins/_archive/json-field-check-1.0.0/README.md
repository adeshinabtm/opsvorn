# JSON field check (1.0.0)

The first release of the JSON field check, kept so the sample registry offers an upgrade path:
install 1.0.0, then upgrade to 1.1.0 and approve the metrics permission it adds, or roll back.

## What it adds

- **Check type "JSON field"** (`json-field`): fetches a URL and checks one field of the JSON body
  (`equals`, `not-equals`, `contains`, `matches`, `greater-than`, `less-than` or `exists`).

## Permissions

- **Network: any public host.** The URL is yours to choose.
