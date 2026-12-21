# JSON field check

A monitor type that fetches a JSON API and asserts on one field of the response, for health
endpoints that answer HTTP 200 even when something inside is broken.

## What it adds

- **Check type "JSON field"** (`json-field`). Pick it under *Monitors → New monitor → Plugin*.

| Field | Meaning |
| --- | --- |
| URL | The endpoint to call. |
| Method | `GET` (default), `POST` or `HEAD`. |
| Field path | A dot path into the body: `status`, `checks.0.state`, `items.length`. |
| Operator | `equals`, `not-equals`, `contains`, `matches` (regular expression), `greater-than`, `less-than` or `exists`. |
| Expected value | Compared as a number for `greater-than` and `less-than`. |
| Headers | One `Name: value` per line, e.g. an API key. |
| Write numeric values as a metric | Numeric fields become the metric `json_field.value`, tagged with the URL's host and the path, so you can chart them. |

The monitor is down when the request fails, the body is not JSON, the field is missing or the
assertion does not hold; the message says which.

## Permissions

- **Network: any public host.** The URL is yours to choose, so the plugin cannot list hosts up front.
- **Metrics.** Writes `json_field.value` (version 1.1.0 and later).

Version 1.0.0 (in `_archive/`) has no metrics permission. Upgrading from it asks you to approve the
new permission; rolling back to it does not.
