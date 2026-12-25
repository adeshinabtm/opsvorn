# Security policy

## Report a vulnerability

Please report security problems privately, not in a public issue:

1. [Open a private report on GitHub](https://github.com/adeshinabtm/opsvorn/security/advisories/new), or
2. write to Cloudvorn through the [contact form](https://www.cloudvorn.com/contact) and start the message with "Opsvorn security".

Say which version you use, how to reproduce the problem and what an attacker could do. Leave out real credentials and personal data. We confirm the report, work on a fix with you and credit you when it is published, unless you prefer otherwise.

## Supported versions

Fixes go into the latest release. Update to it before reporting a problem you see in an older one.

## Run it safely

[Running Opsvorn in production](docs/self-hosting.md) covers HTTPS, the secret key, backups and network access. The main points:

- Put Opsvorn behind HTTPS and set `OPSVORN_BASE_URL` to the public address.
- Set `OPSVORN_SECRET` to a long random value and keep a copy. It signs sessions and encrypts saved passwords, tokens and keys. Without it, a copy of the database is enough to read them.
- Turn on two-factor sign-in or single sign-on for everyone.
- Give each source its own ingest key, so that you can revoke one without touching the others.
