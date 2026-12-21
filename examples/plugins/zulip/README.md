# Zulip

Posts alerts, incidents and monitor changes to a Zulip stream topic, so each service gets its own
threaded conversation.

## What it adds

- **Channel type "Zulip"**.

| Field | Meaning |
| --- | --- |
| Organization URL | `https://<org>.zulipchat.com`. |
| Bot email | The bot's email address. |
| Stream | Default `alerts`. |
| Topic | Empty: one topic per monitor or alert, named after it. |

## Setup

1. Create a bot (*Personal settings → Bots*) and subscribe it to the stream.
2. On the plugin page, set the secret **ZULIP_API_KEY** to the bot's API key.
3. Create a channel and press *Send test*.

## Permissions

- **Network: `*.zulipchat.com` only** (Zulip Cloud).
- **Secret ZULIP_API_KEY**: the bot's API key.
