# notifier

Turns "tell this user about that" into an e-mail — reliably, in the background.

Rails posts a notification and gets an answer in milliseconds. The notifier stores it in its own
Postgres database, and a worker delivers it through an e-mail provider that is slow, flaky and rate
limited. When the outcome is final, the notifier tells Rails with a signed webhook.

```
npm run dev -w @pickup/notifier        # node --watch, port 4002
npm test -w @pickup/notifier           # needs Postgres; creates pickup_notifier_test on first run
npm run db:setup -w @pickup/notifier   # create the database and run migrations (bin/setup does this)
```

## How a notification travels

```
POST /notifications ──▶ notifications table ──▶ DeliveryWorker ──▶ provider
     202 queued            status: queued          │   ▲
                                                   │   └─ refused / timed out: back to queued,
                                                   │      next_attempt_at = now + backoff
                                                   ▼
                              sent, or failed after maxAttempts
                                                   │  (same transaction)
                                                   ▼
                              webhook_events table ──▶ WebhookDispatcher ──▶ Rails
```

| Stage | What happens | Where |
| --- | --- | --- |
| Accept | Validate, render the template (unknown template or missing data → `422`, nothing stored), insert as `queued`, wake the worker. | `src/app.ts`, `src/templates.ts` |
| Claim | The worker takes up to `concurrency − in flight` due rows with `FOR UPDATE SKIP LOCKED`, marks them `sending`, and stamps a **lease** (`locked_by`, `locked_until`). Claiming counts as an attempt. | `src/store.ts` `claim` |
| Throttle | Each send waits for a token from a token-bucket **rate limiter** (`perSecond`, `burst`). | `src/rateLimiter.ts` |
| Send | The provider is called with a timeout. | `src/worker.ts` `deliver` |
| Settle | Success → `sent`. Refused or timed out → back to `queued` with **exponential backoff and full jitter**, or `failed` once `maxAttempts` is reached. Every write checks the worker still holds the lease. | `src/store.ts`, `src/backoff.ts` |
| Protect | Consecutive failures open a **circuit breaker**: no claims during the cooldown, then a single trial send decides whether to close it again. | `src/circuitBreaker.ts` |
| Report | `sent` / `failed` insert a row into `webhook_events` in the same transaction (a transactional outbox). The dispatcher POSTs it to Rails, retrying with backoff. | `src/webhooks.ts` |
| Recover | A worker that dies mid-send leaves a row in `sending`; when its lease expires any worker may claim it again. | `src/store.ts` `claim` |

Three rules hold across `src/store.ts`: time comes from Postgres (`now()`), not from the process;
a worker can only finish a row it still holds the lease for; a final status and its webhook event
are written together.

On `SIGTERM` the service stops accepting requests, lets sends that are already with the provider
finish, hands back rows still waiting for a rate-limit token (refunding the attempt), flushes
webhooks, and exits.

## API

Every endpoint except `/health` needs `Authorization: Bearer $INTERNAL_API_TOKEN`.

### `POST /notifications`

```json
{
  "to": { "user_id": 1, "email": "maya@example.com", "name": "Maya" },
  "template": "participant_joined",
  "data": { "participant_name": "Sam", "event_title": "Sunday morning basketball" },
  "reference": "17"
}
```

`reference` is optional and opaque: the notifier stores it and echoes it back in webhooks so the
caller can find its own record.

| Status | Meaning |
| --- | --- |
| `202 { "id": "<uuid>", "status": "queued" }` | Stored. **Not yet sent.** |
| `400` | Malformed body. |
| `401` | Missing or wrong bearer token. |
| `422 { "error": "invalid_template", "message": "…" }` | Unknown template, or its required data is missing. Nothing was stored. |

Templates: `participant_joined`, `participant_left`, `comment_created`, `event_cancelled`.

### `GET /notifications/:id`

```json
{ "id": "…", "reference": "17", "template": "participant_joined", "status": "sent", "attempts": 2,
  "last_error": null, "created_at": "…", "sent_at": "…", "failed_at": null }
```

`status` is `queued`, `sending`, `sent` or `failed`.

### `GET /stats`

Queue counts, age of the oldest due notification, pending and abandoned webhooks, in-flight sends,
breaker state and rate-limit tokens.

### Webhooks (notifier → Rails)

`POST $WEBHOOK_URL` when a notification becomes `sent` or `failed`:

```json
{
  "id": "<event uuid, stable across retries>",
  "type": "notification.sent",
  "occurred_at": "2026-01-01T10:00:00.000Z",
  "notification": { "id": "…", "reference": "17", "template": "…", "status": "sent", "attempts": 2, "last_error": null, "…": "…" }
}
```

Signed like Stripe's: `X-Pickup-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`
with `NOTIFIER_WEBHOOK_SECRET` (`src/signature.ts`; Rails verifies in `Notifier.valid_signature?`).

- **At least once.** Any non-2xx answer, or none, is retried with backoff up to
  `WEBHOOK_MAX_ATTEMPTS`, then abandoned (the row stays in `webhook_events`).
- **Unordered.** Events for different notifications, and retries, interleave freely.

### Development helpers

| Endpoint | |
| --- | --- |
| `GET /outbox` | E-mails that were really delivered, newest first. This is the "inbox" to check when you want to know what users received. |
| `DELETE /outbox` | Empty it. |
| `GET /chaos`, `PUT /chaos` | Read or change how the provider misbehaves, without a restart. |

## The provider

`src/provider.ts` is a stand-in for a third-party e-mail API. It behaves the way those do on a bad
day, controlled by four numbers (env vars at boot, `PUT /chaos` at runtime):

| Setting | Default | Effect |
| --- | --- | --- |
| `failureRate` | `0.15` | The send fails cleanly. Nothing is delivered. |
| `ghostRate` | `0.05` | The e-mail **is delivered**, but the provider never answers, so the caller sees a timeout. |
| `minLatencyMs`–`maxLatencyMs` | `30`–`400` | How long every call takes. |

Its API is `send(email)` and nothing else: no idempotency keys, no way to ask "did message X go
out?". Treat the provider's behaviour as a given — it is what the outside world looks like.
Everything around it is fair game.

## Layout

| File | |
| --- | --- |
| `migrations/*.sql` | Schema, applied in name order by `migrate()` in `src/db.ts`. |
| `src/store.ts` | Every SQL statement: enqueue, claim, settle, the webhook outbox, stats. |
| `src/worker.ts` | The delivery loop. |
| `src/webhooks.ts` | The webhook dispatch loop. |
| `src/rateLimiter.ts`, `src/circuitBreaker.ts`, `src/backoff.ts`, `src/signature.ts` | Small, pure, separately tested. |
| `src/app.ts` | Wires everything together (`buildNotifier`) and defines the HTTP routes. |
| `test/helpers.ts` | One Postgres schema per test file; a notifier whose loops you step by hand (`worker.tick()`, `drain()`). |

## Logs

```
[13:40:12] INFO: queued "participant_joined" to maya@example.com
[13:40:12] INFO: sent "participant_joined" to maya@example.com in 213ms (attempt 1)
[13:40:12] INFO: webhook notification.sent delivered (attempt 1)
[13:40:14] WARN: "comment_created" to leo@example.com: Provider answered 503 - nothing sent, retrying in 412ms
[13:40:17] WARN: "event_cancelled" to sam@example.com: provider never answered after 1502ms - delivery UNKNOWN, retrying in 890ms
[13:40:21] WARN: circuit breaker closed -> open: pausing sends for 10000ms
```

`LOG_LEVEL=debug` adds the quiet ones, `LOG_FORMAT=json` prints every structured field as JSON, and
`LOG=off` silences the service. See `src/logging.ts`.

## Known limitations

These are real, and two of them are pinned down by tests named `KNOWN LIMITATION: …`.

- **No de-duplication on the way in.** Posting the same notification twice queues it twice. The API
  has no way to say "this is a retry of that earlier request".
- **A timeout is retried like a refusal.** When the provider does not answer in time the worker
  cannot know whether the e-mail went out, and it retries. If it did go out, the user gets it twice.
  The same happens when a worker's lease expires mid-send and another worker takes over.
- **First come, first served.** There are no priorities and no deadlines: an urgent e-mail waits
  behind a backlog, and an e-mail that is no longer worth sending is sent anyway.
- **The rate limiter and circuit breaker are per process.** Two notifier instances would each use the
  provider's full allowance and each have their own idea of whether it is down.
- **Webhooks can be abandoned.** After `WEBHOOK_MAX_ATTEMPTS` the caller is never told, unless it
  asks `GET /notifications/:id`.
- **Nothing is ever cleaned up.** Sent notifications and delivered webhook events stay forever.
