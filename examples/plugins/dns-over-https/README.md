# DNS over HTTPS

Resolves a record through a public DNS-over-HTTPS resolver (Cloudflare, Google or Quad9) and checks
the answer, so you see what the internet sees rather than what your network's resolver says.

## What it adds

- **Check type "DNS record (DoH)"** (`doh-record`).

| Field | Meaning |
| --- | --- |
| Name | The name to look up, e.g. `www.example.com`. |
| Record type | `A` (default), `AAAA`, `CNAME`, `MX`, `TXT`, `NS` or `CAA`. |
| Resolver | `cloudflare` (default), `google` or `quad9`. |
| Expected | Down unless one answer contains this text (empty: any answer will do). |

## Permissions

- **Network: `cloudflare-dns.com`, `dns.google` and `dns.quad9.net:5053` only.** The sandbox refuses
  every other host, which makes this a good example of a narrow network permission.
