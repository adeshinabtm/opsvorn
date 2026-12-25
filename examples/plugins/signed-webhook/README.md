# Signed webhook

A workflow action that POSTs JSON to any endpoint with an HMAC-SHA256 signature, so the receiver can
verify that the call came from your Opsvorn workspace.

## What it adds

- **Workflow action "Send signed webhook"** (`plugin.opsvorn.signed-webhook.send`). Inputs: URL, event
  name and a JSON payload. Outputs: `status`, `deliveryId`, `signature` and `durationMs`.

The request body is `{ event, deliveryId, sentAt, run, payload }`, sent with these headers:

| Header | Value |
| --- | --- |
| `X-Opsvorn-Signature` | `sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">` |
| `X-Opsvorn-Timestamp` | Unix seconds; reject old ones to stop replays. |
| `X-Opsvorn-Event` | The event name. |
| `X-Opsvorn-Delivery` | A unique id per delivery. |

Verifying on the receiving side (Node.js):

```js
const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
```

## Settings

- **Signature header**: default `X-Opsvorn-Signature`.

## Permissions

- **Network: any public host**, because the endpoint is yours to choose.
- **Secret WEBHOOK_SECRET**: the shared signing secret.
