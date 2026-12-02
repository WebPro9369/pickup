# mailroom

A pretend third-party messaging API for e-mail, push notifications and SMS. It plays the part of
SendGrid, Twilio or Firebase so that the notifier has a realistic outside world to deal with, without
anyone needing an account, an API key or a network connection.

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
{ "channel": "email", "to": "maya@example.com", "subject": "Sam joined", "body": "Sam is in.", "reference": "your-own-id" }
```

| `channel` | `to` must be | `subject` | Rate limit (all callers combined) |
| --- | --- | --- | --- |
| `email` (default) | an e-mail address | the subject line | 5 per second, burst 10 |
| `push` | a device token (8–200 letters, digits, `:`, `_`, `-`) | the title | 25 per second, burst 50 |
| `sms` | a phone number in international format, `+15551230001` | not used | 2 per second, burst 5 |

An address that is malformed for its channel is rejected with `422`, like any other bad recipient.

| Status | Meaning | Safe to retry? |
| --- | --- | --- |
| `202 { "id": "msg_…", "status": "accepted" }` | Accepted. **Not yet delivered.** | — |
| `422 { "error": "invalid_recipient" }` | This message will never be accepted. | No |
| `429 { "error": "rate_limited", "retry_after_ms": 180 }` + `Retry-After` | Over that channel's rate limit. Nothing was accepted. | Yes, after the wait |
| `503 { "error": "temporarily_unavailable" }` | Trouble on our side. Nothing was accepted. | Yes |
| *no answer* | The request timed out. **It may or may not have been accepted.** | Not without checking |

There are no idempotency keys. Sending the same content twice is two messages.

A request whose connection is closed before it has been processed is not accepted.

### `GET /v1/messages/:id`

```json
{ "id": "msg_…", "channel": "email", "to": "…", "subject": "…", "reference": "your-own-id", "status": "delivered",
  "bounce_reason": null, "bounce_type": null, "accepted_at": "…", "settled_at": "…" }
```

`status` is `accepted`, then `delivered` or `bounced`. Always up to date.

A bounce has a `bounce_type`:

- `hard` — the address itself is no good ("mailbox does not exist", "number is not in service").
  Sending to it again will never work.
- `soft` — this message could not be delivered ("mailbox is full", "handset was unreachable"). The
  next one may well be.

### `GET /v1/messages?reference=…`

Every message sent with that reference. **Eventually consistent:** a message appears in search
within 2 seconds of being accepted (`maxLookupLagMs`), usually sooner. Before that, "not found" does
not mean "not sent".

### Delivery receipts (webhooks)

When a message is delivered or bounces, a receipt is POSTed to the configured URLs
(`MAILROOM_RECEIPT_URLS`, by default both notifier instances, taken in turn):

```json
{ "id": "rcpt_…", "type": "message.delivered", "occurred_at": "…",
  "message": { "id": "msg_…", "reference": "your-own-id", "status": "delivered", "bounce_reason": null, "bounce_type": null } }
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
| `bounceRate` | `0.02` | Accepted messages that bounce (softly) instead of being delivered. |
| `minLatencyMs`–`maxLatencyMs` | `30`–`400` | How long a send takes to process. |
| `minDeliveryMs`–`maxDeliveryMs` | `200`–`2000` | How long after acceptance a message settles. |
| `maxLookupLagMs` | `2000` | How far search can lag behind acceptance. |
| `duplicateReceiptRate` | `0.1` | Receipts sent twice. |
| `dropReceiptRate` | `0.05` | Receipts never sent. |

Some addresses behave the same way every time, on each channel:

| Channel | Always rejected with `422` | Always accepted, then **hard**-bounces |
| --- | --- | --- |
| `email` | anything `@invalid.test` | anything `@bounce.test` |
| `push` | tokens starting `invalid-` | tokens starting `bounce-` |
| `sms` | numbers ending `9999` | numbers ending `0000` |

```bash
curl -s -X PUT -H "Authorization: Bearer dev-mailroom-key" -H "Content-Type: application/json" -d '{"ghostRate": 0.5}' localhost:4010/chaos
```

## Seeing what happened

| Endpoint | |
| --- | --- |
| `GET /inbox` | Messages that were really delivered, on any channel, newest first. `?channel=sms` narrows it down. The place to look when you want to know what users received — and whether anyone received something twice. |
| `DELETE /inbox` | Forget every message. |
| `GET /stats` | Counters: `accepted`, `rate_limited`, `refused`, `rejected`, `ghosted`, `delivered`, `bounced`, with `accepted` and `rate_limited` also broken down `by_channel`. A `rate_limited` count that keeps climbing means the callers are, together, sending too fast on that channel. |
