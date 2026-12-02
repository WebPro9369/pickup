# mailroom

A pretend third-party e-mail API. It plays the part of SendGrid, Postmark or SES so that the notifier
has a realistic outside world to deal with, without anyone needing an account, an API key or a
network connection.

**This is not part of the product.** Treat it the way you would treat a vendor: read its API, cope
with its behaviour, and don't change it to make your life easier.

```
npm run dev -w @pickup/mailroom     # node --watch, port 4010
npm test -w @pickup/mailroom
```

Everything is kept in memory. A restart forgets every message — like a new day at a vendor that has
lost your data, which also happens.

## API

All endpoints except `/health` need `Authorization: Bearer $MAILROOM_API_KEY` (`dev-mailroom-key`).

### `POST /v1/messages`

```json
{ "to": "maya@example.com", "subject": "Sam joined", "body": "Sam is in.", "reference": "your-own-id" }
```

| Status | Meaning | Safe to retry? |
| --- | --- | --- |
| `202 { "id": "msg_…", "status": "accepted" }` | Accepted. **Not yet delivered.** | — |
| `422 { "error": "invalid_recipient" }` | This message will never be accepted. | No |
| `429 { "error": "rate_limited", "retry_after_ms": 180 }` + `Retry-After` | Over the rate limit. Nothing was accepted. | Yes, after the wait |
| `503 { "error": "temporarily_unavailable" }` | Trouble on our side. Nothing was accepted. | Yes |
| *no answer* | The request timed out. **It may or may not have been accepted.** | Not without checking |

The rate limit is **5 sends per second with a burst of 10, across all callers combined.**

There are no idempotency keys. Sending the same content twice is two messages.

A request whose connection is closed before it has been processed is not accepted.

### `GET /v1/messages/:id`

```json
{ "id": "msg_…", "to": "…", "subject": "…", "reference": "your-own-id", "status": "delivered",
  "bounce_reason": null, "accepted_at": "…", "settled_at": "…" }
```

`status` is `accepted`, then `delivered` or `bounced`. Always up to date.

### `GET /v1/messages?reference=…`

Every message sent with that reference. **Eventually consistent:** a message appears in search
within 2 seconds of being accepted (`maxLookupLagMs`), usually sooner. Before that, "not found" does
not mean "not sent".

### Delivery receipts (webhooks)

When a message is delivered or bounces, a receipt is POSTed to the configured URLs
(`MAILROOM_RECEIPT_URLS`, by default both notifier instances, taken in turn):

```json
{ "id": "rcpt_…", "type": "message.delivered", "occurred_at": "…",
  "message": { "id": "msg_…", "reference": "your-own-id", "status": "delivered", "bounce_reason": null } }
```

Signed as `X-Pickup-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with
`MAILROOM_RECEIPT_SECRET`.

Receipts are best-effort, as they are everywhere: retried a few times on failure, **sometimes sent
twice** (as two receipts with different ids), **sometimes never sent**, and in no particular order —
a receipt can arrive before the `202` that announced the message.

## Making it misbehave

`GET /chaos` shows the current settings; `PUT /chaos` changes any of them while it runs.

| Setting | Default | Effect |
| --- | --- | --- |
| `failureRate` | `0.1` | Sends answered with `503`. |
| `ghostRate` | `0.05` | Sends accepted, but the response never arrives. |
| `rejectRate` | `0` | Sends answered with `422`. |
| `bounceRate` | `0.02` | Accepted messages that bounce instead of being delivered. |
| `minLatencyMs`–`maxLatencyMs` | `30`–`400` | How long a send takes to process. |
| `minDeliveryMs`–`maxDeliveryMs` | `200`–`2000` | How long after acceptance a message settles. |
| `maxLookupLagMs` | `2000` | How far search can lag behind acceptance. |
| `duplicateReceiptRate` | `0.1` | Receipts sent twice. |
| `dropReceiptRate` | `0.05` | Receipts never sent. |

Two addresses behave the same way every time: anything `@invalid.test` is rejected with `422`, and
anything `@bounce.test` is accepted and then bounces.

```bash
curl -s -X PUT -H "Authorization: Bearer dev-mailroom-key" -H "Content-Type: application/json" -d '{"ghostRate": 0.5}' localhost:4010/chaos
```

## Seeing what happened

| Endpoint | |
| --- | --- |
| `GET /inbox` | E-mails that were really delivered, newest first. The place to look when you want to know what users received — and whether anyone received something twice. |
| `DELETE /inbox` | Forget every message. |
| `GET /stats` | Counters: `accepted`, `rate_limited`, `refused`, `rejected`, `ghosted`, `delivered`, `bounced`. A `rate_limited` count that keeps climbing means the callers are, together, sending too fast. |
