# notifier

Turns "tell this user about that" into an e-mail — reliably, in the background, on as many instances
as you care to run.

Rails posts a notification and gets an answer in milliseconds. The notifier stores it in its own
Postgres database; workers deliver it through an e-mail provider that is slow, flaky, rate limited
and sometimes silent; and Rails is told, by signed webhook, when the e-mail is sent and when it is
delivered or bounces.

```
npm run dev -w @pickup/notifier        # node --watch, port 4002 (bin/dev runs a second one on 4003)
npm test -w @pickup/notifier           # needs Postgres; creates pickup_notifier_test on first run
npm run db:setup -w @pickup/notifier   # create the database and run migrations (bin/setup does this)
```

The provider is [`services/mailroom`](../mailroom/README.md), a local stand-in for a third-party
API. Read its README as you would a vendor's documentation: this service is built around exactly
what it promises and what it doesn't.

## The life of a notification

```
                 ┌────────── temporary failure: backoff, try again ──────────┐
                 ▼                                                           │
 POST ──▶ queued ──claim──▶ sending ──accepted──▶ sent ──receipt / lookup──▶ delivered
 202                          │  │                 ▲                    └──▶ bounced
                              │  └─ no answer ─▶ verifying ─ found ──┘
                              │                      └─ not found ──▶ queued (retry) or failed
                              └─ rejected for good, or out of attempts ──▶ failed
```

| Status | Meaning |
| --- | --- |
| `queued` | Waiting for its turn, or for a retry's backoff to pass. |
| `sending` | A worker holds the lease and is calling the provider. |
| `verifying` | The send's outcome is **unknown**. It is not retried until the provider has been asked. |
| `sent` | The provider accepted it. Delivery is not yet confirmed. |
| `delivered` / `bounced` | What finally happened, from a receipt or from asking. Final. |
| `failed` | The provider never took it: rejected for good, or out of attempts. Final. |

## How it works

Each worker pass (`src/worker.ts`) uses its free slots for two things.

**1. Verify.** It claims notifications whose fate has to be looked up: sends that timed out, rows
left in `sending` by a worker whose lease expired, and `sent` rows whose receipt is overdue. Lookups
have no side effects and don't use the send allowance.

**2. Send.** For the notifications that are due it:

1. asks the **shared circuit breaker** how many sends may start;
2. takes that many tokens from the **shared rate limiter**;
3. claims exactly that many rows with `FOR UPDATE SKIP LOCKED`, stamping a **lease**
   (`locked_by`, `locked_until`), and refunds tokens it could not use;
4. calls the provider with a timeout and acts on the answer:

| Provider says | Meaning | What the worker does |
| --- | --- | --- |
| `202` | accepted | `sent`; wait for the receipt |
| `503`, refused connection | **temporary** — nothing accepted | retry with exponential backoff and full jitter; `failed` after `maxAttempts`; counts toward the breaker |
| `429` | **rate limited** — nothing accepted | every instance pauses for the time given; the try is refunded; does not count toward the breaker |
| `422` and other 4xx | **permanent** — never will be accepted | `failed` at once, no retry |
| timeout, dropped connection | **unknown** | `verifying`. Never retried blind. |

### Unknown outcomes

A timeout does not say whether the e-mail went out, and the provider has no idempotency keys, so a
blind retry risks a duplicate. Every send therefore carries the notification's id as `reference`,
and an unknown send is resolved by searching for it:

- **Found** → it was accepted: `sent` (or straight to `delivered` / `bounced`).
- **Not found** → that only means "not sent" once the provider's search has had time to catch up.
  The worker waits until `lookupSlaMs` after the attempt (5 s; the provider promises 2 s), asks
  again, and only then retries or fails.

A worker that dies mid-send leaves the same uncertainty. Its row is not handed out for sending
again; when the lease expires it is claimed for verification and goes through the same steps.

### Delivery confirmation

`sent` becomes `delivered` or `bounced` when the provider's receipt arrives at
`POST /provider/receipts` on any instance. Receipts are late, duplicated, out of order and
sometimes missing, so:

- they are matched by the provider's message id **or** by `reference` — a receipt that beats the
  send's own `202` home, or follows a send we never heard back from, still lands;
- applying one is idempotent, and nothing leaves a final status;
- if none has arrived after `receiptTimeoutMs`, a worker asks `GET /v1/messages/:id`, backing off,
  and after `receiptGiveUpMs` leaves the notification as `sent` with a note.

### Running several instances

`bin/dev` starts two. They share nothing but Postgres, and that is where everything they must agree
on lives:

| Shared thing | Why it cannot be per process | Where |
| --- | --- | --- |
| The queue | A notification must be sent by one instance only. | `store.claim`, `SKIP LOCKED` |
| The rate limit | The provider's limit is for all of us together. A bucket per instance would send at double the rate. | `rate_limits` table, `src/rateLimiter.ts` |
| The circuit breaker | One instance must not keep hammering a provider another has given up on, and a recovering provider should get one trial send, not one per instance. | `circuit_breakers` table, `src/circuitBreaker.ts` |

The rate limiter is a token bucket computed in a single statement under the row lock, using the
database clock; a `429` from the provider blocks the bucket for everyone. The breaker is closed /
open / half-open; the half-open trial belongs to one named instance and can be taken over if that
instance never reports back.

### Rules that hold throughout `src/store.ts`

1. Time comes from Postgres, never from the process.
2. A worker settles only rows it still holds the lease for; if the lease moved on, its write matches
   nothing.
3. Facts from the provider (receipts, lookup results) are applied without a lease — they are true
   whoever holds the row — and never overturn a final status.
4. A status Rails cares about and its webhook event are written in one transaction (a transactional
   outbox, delivered by `src/webhooks.ts`).

On `SIGTERM` an instance stops accepting requests, lets sends that are with the provider finish,
flushes webhooks, and exits. On `kill -9` its in-flight rows wait out their lease and are verified.

## API

Every endpoint except `/health` and `/provider/receipts` needs
`Authorization: Bearer $INTERNAL_API_TOKEN`.

### `POST /notifications`

```json
{
  "to": { "user_id": 1, "email": "maya@example.com", "name": "Maya" },
  "template": "participant_joined",
  "data": { "participant_name": "Sam", "event_title": "Sunday morning basketball" },
  "reference": "17"
}
```

`reference` is optional and opaque: it is stored and echoed back in webhooks so the caller can find
its own record.

| Status | Meaning |
| --- | --- |
| `202 { "id": "<uuid>", "status": "queued" }` | Stored. **Not yet sent.** |
| `400` | Malformed body. |
| `401` | Missing or wrong bearer token. |
| `422 { "error": "invalid_template", "message": "…" }` | Unknown template, or its required data is missing. Nothing was stored. |

Templates: `participant_joined`, `participant_left`, `comment_created`, `event_cancelled`.

### `GET /notifications/:id`

```json
{ "id": "…", "reference": "17", "template": "participant_joined", "status": "delivered", "attempts": 2,
  "last_error": null, "created_at": "…", "sent_at": "…", "delivered_at": "…", "bounced_at": null, "failed_at": null }
```

### `GET /stats`

Counts per status, age of the oldest due notification, pending and abandoned webhooks, this
instance's in-flight work, and the shared breaker state and rate-limit tokens.

### `POST /provider/receipts`

For the provider, not for Rails. Authenticated by `X-Pickup-Signature` with
`MAILROOM_RECEIPT_SECRET`. Answers `204` to anything it understood, including duplicates and
messages that are not ours.

### Webhooks (notifier → Rails)

`POST $WEBHOOK_URL` for each of `notification.sent`, `notification.delivered`,
`notification.bounced` and `notification.failed`:

```json
{
  "id": "<event uuid, stable across retries>",
  "type": "notification.delivered",
  "occurred_at": "2026-01-01T10:00:00.000Z",
  "notification": { "id": "…", "reference": "17", "template": "…", "status": "delivered", "attempts": 1, "last_error": null, "…": "…" }
}
```

Signed `X-Pickup-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with
`NOTIFIER_WEBHOOK_SECRET` (`src/signature.ts`; Rails verifies in `Notifier.valid_signature?`).

- **At least once.** Any non-2xx answer, or none, is retried with backoff up to
  `WEBHOOK_MAX_ATTEMPTS`, then abandoned (the row stays in `webhook_events`).
- **Unordered.** `delivered` can arrive before `sent`. Rails only ever moves a notification forwards.

## Layout

| File | |
| --- | --- |
| `migrations/*.sql` | Schema, applied in name order by `migrate()` in `src/db.ts`. |
| `src/store.ts` | Every statement about notifications and the webhook outbox. |
| `src/worker.ts` | The verify-and-send loop. |
| `src/provider.ts` | The provider's interface, the HTTP client, and the classification of its failures. |
| `src/rateLimiter.ts`, `src/circuitBreaker.ts` | The two pieces of state shared between instances. |
| `src/webhooks.ts` | Delivers the outbox to Rails. |
| `src/backoff.ts`, `src/signature.ts` | Small and pure. |
| `src/app.ts` | Wires everything together (`buildNotifier`) and defines the HTTP routes. |
| `test/helpers.ts` | One Postgres schema per test file; a scriptable `FakeProvider`; a notifier whose loops you step by hand (`worker.tick()`, `drain()`), including two instances on one database. |

## Logs

```
[13:40:12] INFO: queued "participant_joined" to maya@example.com
[13:40:12] INFO: sent "participant_joined" to maya@example.com in 213ms (attempt 1)
[13:40:13] INFO: receipt: msg_4f… delivered
[13:40:14] WARN: "comment_created" to leo@example.com: provider answered 503 - nothing sent, retrying in 412ms
[13:40:17] WARN: "event_cancelled" to sam@example.com: provider timeout after 1502ms - delivery UNKNOWN, will ask the provider
[13:40:22] INFO: "event_cancelled" to sam@example.com: the provider did accept it (attempt 1)
[13:40:30] WARN: circuit breaker closed -> open: all instances pause sending for 10000ms
```

`LOG_LEVEL=debug` adds the quiet ones, `LOG_FORMAT=json` prints every structured field as JSON, and
`LOG=off` silences the service. See `src/logging.ts`.

## Known limitations

- **No de-duplication on the way in.** Posting the same notification twice queues it twice. The API
  has no way to say "this is a retry of that earlier request". Pinned by the test
  `KNOWN LIMITATION: the same request posted twice is queued twice`.
- **"Exactly once" rests on the provider's promise.** If its search lags longer than `lookupSlaMs`,
  a send that did go out is judged not sent and retried. A worker that is frozen (not dead) past its
  lease and then resumes its send can also produce a duplicate; the send timeout is far shorter than
  the lease to make that unlikely, not impossible.
- **First come, first served.** There are no priorities and no deadlines: an urgent e-mail waits
  behind a backlog, and an e-mail that is no longer worth sending is sent anyway.
- **A crashed instance's sends wait out the lease** (30 s) before anyone looks at them.
- **Webhooks to Rails can be abandoned.** After `WEBHOOK_MAX_ATTEMPTS` Rails is never told, unless it
  asks `GET /notifications/:id`.
- **Every send costs a few extra queries** for the shared limiter and breaker. Fine at 5 e-mails a
  second; at 5,000 it would need rethinking.
- **Nothing is ever cleaned up.** Settled notifications and delivered webhook events stay forever.
