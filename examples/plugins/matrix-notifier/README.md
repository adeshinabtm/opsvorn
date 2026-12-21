# Matrix notifier

Sends alerts, incidents and monitor changes to a Matrix room as formatted messages, through any
homeserver.

## What it adds

- **Channel type "Matrix"**. Create it under *Notifications → Channels → New channel*, then use it
  on monitors, escalation steps and incident updates like any built-in channel.

| Field | Meaning |
| --- | --- |
| Homeserver URL | Default `https://matrix.org`. |
| Room ID | The internal ID (`!abc:matrix.org`, *Room settings → Advanced*), not the alias. |
| Message type | `m.notice` (default; most clients do not ping for notices) or `m.text`. |

## Setup

1. Create a bot account, invite it to the room and copy its access token.
2. On the plugin page, set the secret **MATRIX_TOKEN** to that token.
3. Create a channel and press *Send test*.

## Permissions

- **Network: any public host**, because the homeserver is yours to choose.
- **Secret MATRIX_TOKEN**: the bot's access token, stored encrypted and only readable by this plugin.
