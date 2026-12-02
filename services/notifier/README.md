# notifier

Turns "tell this user about that" into a message that actually arrives — by e-mail, push or SMS,
falling back from one to the next — reliably, in the background, on as many instances as you care
to run.

Rails posts a notification with a plan ("e-mail; if that hasn't arrived in two minutes, push; then
SMS") and gets an answer in milliseconds. The notifier stores it in its own Postgres database;
workers carry out the plan through a provider that is slow, flaky, rate limited and sometimes
silent; and Rails is told, by signed webhook, when it was sent, and when it was delivered or could
not be.

```
npm run dev -w @pickup/notifier        # node --watch, port 4002 (bin/dev runs a second one on 4003)
npm test -w @pickup/notifier           # needs Postgres; creates pickup_notifier_test on first run
npm run db:setup -w @pickup/notifier   # create the database and run migrations (bin/setup does this)
```

The provider is [`services/mailroom`](../mailroom/README.md), a local stand-in for a third-party
API. Read its README as you would a vendor's documentation: this service is built around exactly
what it promises and what it doesn't.

## Two levels: notifications and deliveries

A **notification** is what the caller asked for: a recipient, a template, and a plan. A
**delivery** is one channel's attempt to carry it out. A notification has one delivery per channel
it has got round to trying.

```
notification   held ─┐                                              (waiting for its digest window)
                     ▼
               pending ──────────────────────────────▶ delivered   (some channel got through)
                  │                                 └▶ failed      (none did: a "dead letter")
                  │                                 └▶ unconfirmed (a provider took it; never confirmed)
                  ▼
delivery       queued ─claim─▶ sending ─accepted─▶ sent ─receipt / lookup─▶ delivered
(per channel)     ▲               │  │               ▲                 ├──▶ bounced
                  │               │  └─ no answer ─▶ verifying         └──▶ unconfirmed
                  └── temporary ──┘                      └─ not found ─▶ queued (retry) or failed
                      failure, backoff
               also: suppressed · skipped · cancelled   (never sent; see below)
```

| Delivery status | Meaning |
| --- | --- |
| `queued` | Waiting for its turn, or for a retry's backoff to pass. |
| `sending` | A worker holds the lease and is calling the provider. |
| `verifying` | The send's outcome is **unknown**. It is not retried until the provider has been asked. |
| `sent` | The provider accepted it. Delivery is not yet confirmed. |
| `delivered` / `bounced` | What finally happened, from a receipt or from asking. |
| `unconfirmed` | Accepted, but we stopped waiting for confirmation. A late receipt can still settle it. |
| `failed` | The provider never took it: rejected for good, or out of attempts. |
| `suppressed` | Never queued: the address is on the suppression list. |
| `skipped` | Never queued: the recipient has no address for this channel. |
| `cancelled` | Was queued, but another channel delivered first. |

## Digests

Twenty "new comment" e-mails in five minutes should be one e-mail. A notification posted with
`digest: { key, window_ms }` is not sent straight away: it is **held**, in a bucket with the
recipient's other held notifications that carry the same key.

When a bucket's oldest notification has waited its full window — or the bucket reaches
`DIGEST_MAX_ITEMS` (20), whichever is first — the worker closes it:

- **One notification in it:** it is released and sent as itself.
- **Several:** one new notification with the template `digest` is created to stand for them. It has
  the plan and group of the oldest member and the content of all of them (`renderDigest` in
  `src/templates.ts`), and goes through the queue, fallback and all, like any other.

The held notifications become **members** of the digest (`digest_id`). They have no deliveries of
their own; their status is kept a copy of the digest's. The caller never asked for a digest and has
no record of one, so whatever happens to it is reported **once per member**, under each member's own
reference: two comments digested into one e-mail produce two `notification.delivered` webhooks.

A notification that arrives while its bucket is being closed starts a new bucket; a digest is never
rewritten after it has been created. Two instances that find the same bucket due at the same moment
are kept apart by a transaction-level advisory lock on the bucket's key. A failed digest is one dead
letter, and replaying it puts its members back in play with it.

## The plan: channels and fallback

`channels: ["email", "push", "sms"]` and `fallback_after_ms: 120000` mean:

1. Start with e-mail.
2. The moment e-mail has **definitely not** delivered (bounced, failed, suppressed, no address),
   start push.
3. If e-mail has not delivered after two minutes, start push **as well** — the e-mail keeps going.
   This is *escalation*. Whichever arrives first wins.
4. The same again from push to SMS.
5. When a channel delivers, the notification is `delivered` via that channel, and channels still
   waiting in the queue are `cancelled`. A message already with the provider cannot be recalled, so
   occasionally a user gets it twice, on two channels.
6. When the plan is exhausted and nothing is still in flight, the notification is `failed`, with a
   one-line account of what happened on each channel.

Content is rendered per channel (`src/templates.ts`): the full e-mail, a title and one line for
push, one line cut to a single 160-character segment for SMS.

All of this is decided in the database, in the same transaction as the delivery change that caused
it (`progress`, `conclude` and `startNextChannel` in `src/store.ts`).

## How a pass of the worker goes

`src/worker.ts`, on every instance:

**0. Release digests.** Buckets whose window has closed, or that are full, are turned into something
to send. No provider call; just rows.

**1. Escalate.** Notifications whose current channel has had its time get their next channel
started. No provider call; just rows.

**2. Verify.** It claims deliveries whose fate has to be looked up: sends that timed out, rows left
in `sending` by a worker whose lease expired, and `sent` rows whose receipt is overdue. Lookups have
no side effects and don't use the send allowance.

**3. Send, channel by channel.** The channels take turns going first. For each one it:

1. asks that channel's **shared circuit breaker** how many sends may start;
2. takes that many tokens from that channel's **shared rate limiter**;
3. claims exactly that many deliveries — **fairly across groups** (below) — with
   `FOR UPDATE SKIP LOCKED`, stamping a **lease** (`locked_by`, `locked_until`), and refunds tokens
   it could not use;
4. checks the address has not been suppressed in the meantime;
5. calls the provider with a timeout and acts on the answer:

| Provider says | Meaning | What the worker does |
| --- | --- | --- |
| `202` | accepted | `sent`; wait for the receipt |
| `503`, refused connection | **temporary** — nothing accepted | retry with exponential backoff and full jitter; `failed` after `maxAttempts`; counts toward the breaker |
| `429` | **rate limited** — nothing accepted | every instance pauses that channel for the time given; the try is refunded; does not count toward the breaker |
| `422` and other 4xx | **permanent** — never will be accepted | `failed` at once, no retry; a bad address is suppressed |
| timeout, dropped connection | **unknown** | `verifying`. Never retried blind. |

Before the sends of each pass it **tunes** — see "Adaptive sending" below.

**4. Maintain.** Now and then, one instance purges old finished rows.

### Adaptive sending

The configured rate for a channel is a **ceiling**, not a promise. What the provider will actually
take changes: its limit may be lower than we were told, we may not be its only customer, it may be
having a bad afternoon. So the workers measure how their sends are going and tune two things per
channel.

**The shared rate** (all instances, one number in `rate_limits`). Additive increase,
multiplicative decrease — the scheme TCP uses for the same problem (`decideRate` in
`src/worker.ts`):

| What the last `ADAPTIVE_WINDOW_MS` looked like | The rate |
| --- | --- |
| Rate limited, even once | × 0.7 |
| Struggling: 30% or more of sends failing or unanswered, or p95 over twice the target | × 0.85 |
| Healthy (few failures, p95 within target) **and** the rate was holding work back | + 10% of the ceiling |
| Anything else | unchanged |

It never exceeds the ceiling or drops below a tenth of it. It is raised only on evidence of demand:
a rate nobody is running into is not worth probing upwards. The result is a sawtooth that hovers
just under what the provider takes. Pointed at a provider that allowed 2 e-mails a second while
configured for 4.5, two instances settled around 2 within fifteen seconds.

A rate change is claimed in the database (`limiter.adjust`), at most once per
`ADAPTIVE_INTERVAL_MS` across all instances, by whichever instance gets there with a reason to
change it. After cutting the rate an instance forgets its measurements, so the same bad minute is
not punished twice.

**Each instance's own in-flight limit** (in memory; `decideConcurrency`). The rate limits how often
sends *start*; this limits how many are *out*. At five a second, a provider answering in 100 ms has
one send in flight and one answering in 5 s has twenty-five — and piling more onto a provider that
slow only makes it slower. Slow or failing sends shrink the limit; quick ones grow it back, one at a
time, when it was what held work back.

**Slow start.** When a channel's circuit breaker closes again, its rate restarts at a quarter of the
ceiling. One successful trial says the provider is back, not that it is ready for full speed.

This is separate from the immediate reaction to a `429`, which is to block the channel for as long
as the provider asked (`limiter.penalize`). That stops the bleeding; tuning the rate is what stops
it happening again a second later.

`GET /stats` shows, per channel, the current rate against its ceiling with who last changed it and
why, and under `lanes` what this instance has measured (sends, failures, p50, p95) and its
in-flight limit. `ADAPTIVE_RATES=off` pins everything at the configured values.

### Fair queuing

Rails tags each notification with a `group` — the event it is about. Deliveries are not claimed
oldest-first across the board. Within a channel they are ranked inside their group, and claimed by
rank: the oldest of every group first, then the second-oldest of every group, and so on. An event
with two hundred queued comment e-mails therefore cannot make a cancellation notice for another
event wait behind them; it gets one slot per round like everyone else, and its backlog still
drains. The query and its reasoning are in `store.claim`.

### Unknown outcomes

A timeout does not say whether the message went out, and the provider has no idempotency keys, so a
blind retry risks a duplicate. Every send therefore carries the delivery's id as `reference`, and
an unknown send is resolved by searching for it:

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
- applying one is idempotent, and nothing leaves a settled status;
- if none has arrived after `receiptTimeoutMs`, a worker asks `GET /v1/messages/:id`, backing off,
  and after `receiptGiveUpMs` closes the delivery as `unconfirmed`.

### Suppression list

Some addresses must not be sent to again: every further attempt costs money and sender reputation
and cannot succeed. An address is added automatically on a **hard bounce** ("mailbox does not
exist") or when the provider rejects it as invalid. A **soft bounce** ("mailbox is full") fails
that one delivery and leaves the address alone.

A delivery to a listed address is never queued — it is recorded as `suppressed` and the plan moves
straight on — and one that was queued before the address was listed is closed when a worker picks
it up. Operators can see, add to and lift the list through the API.

### Dead letters and replay

A notification no channel could deliver is a dead letter. `GET /dead-letters` lists them with what
went wrong on each channel; `POST /dead-letters/:id/replay` gives one another go, and
`POST /dead-letters/replay` many — after an outage, say. A replay is a new **run** of the whole
plan. The old run's deliveries are kept as history, and anything a straggler from the old run does
later is recorded on it and otherwise ignored.

### Housekeeping

Finished notifications are deleted after `RETENTION_DAYS` (14), dead letters after three times that,
delivered webhook events after the same 14 days — in small batches, and never while Rails is still
owed a webhook about them. The task is claimed with a single `UPDATE` on its row in
`maintenance_tasks`, so exactly one instance runs it per interval without anyone being in charge.

### Running several instances

`bin/dev` starts two. They share nothing but Postgres, and that is where everything they must agree
on lives:

| Shared thing | Why it cannot be per process | Where |
| --- | --- | --- |
| The queue | A delivery must be sent by one instance only. | `store.claim`, `SKIP LOCKED` |
| The plan | Two receipts for one notification may land on different instances at once. | `store.progress`, row lock on the notification |
| The rate limits | The provider's limits are for all of us together. A bucket per instance would send at double the rate. | `rate_limits`, one row per channel, `src/rateLimiter.ts` |
| The current rate | An instance that has been told to slow down must slow everyone down. | the same row; `limiter.adjust`, `limiter.slowStart` |
| The circuit breakers | One instance must not keep hammering a channel another has given up on, and a recovering channel should get one trial send, not one per instance. | `circuit_breakers`, one row per channel, `src/circuitBreaker.ts` |
| Housekeeping | Two instances purging at once just get in each other's way. | `maintenance_tasks` |

Each channel has its own rate limit and breaker: a broken SMS gateway says nothing about e-mail.

### Rules that hold throughout `src/store.ts`

1. Time comes from Postgres, never from the process.
2. A worker settles only deliveries it still holds the lease for; if the lease moved on, its write
   matches nothing.
3. Facts from the provider (receipts, lookup results) are applied without a lease — they are true
   whoever holds the row — and never overturn a settled status.
4. Whenever a delivery changes in a way that matters to its notification, the notification is
   brought up to date, and the webhook event written, in the same transaction.
5. Lock order is delivery first, then its notification. Code that holds a notification and needs
   sibling deliveries skips any that are locked.
6. Only deliveries of the notification's current run count.
7. A digest stands for its members: it has the deliveries, they have the caller's references, and
   everything reported about it is reported once per member.

On `SIGTERM` an instance stops accepting requests, lets sends that are with the provider finish,
flushes webhooks, and exits. On `kill -9` its in-flight rows wait out their lease and are verified.

## API

Every endpoint except `/health` and `/provider/receipts` needs
`Authorization: Bearer $INTERNAL_API_TOKEN`.

### `POST /notifications`

```json
{
  "to": { "user_id": 1, "email": "maya@example.com", "name": "Maya", "phone": "+15551230001", "push_token": "device-token-maya" },
  "template": "event_cancelled",
  "data": { "event_title": "Sunday morning basketball", "event_id": 3 },
  "channels": ["email", "push", "sms"],
  "fallback_after_ms": 120000,
  "group": "event:3",
  "digest": { "key": "comment_created:event:3", "window_ms": 60000 },
  "reference": "17"
}
```

| Field | |
| --- | --- |
| `digest` | `{ key, window_ms }`: hold it for up to `window_ms` and send it together with this recipient's other notifications that carry the same `key`. Omit to send at once. |
| `to` | `user_id` is required; `email`, `phone` (international format) and `push_token` are each optional. |
| `channels` | Channels to try, in order. Default `["email"]`. |
| `fallback_after_ms` | How long a channel gets before the next is started as well. Omit to move on only when a channel has definitely not delivered. |
| `group` | Deliveries in different groups take turns. Omit and the notification shares the "no group" lane. |
| `reference` | Opaque; echoed back in webhooks so the caller can find its own record. |

| Status | Meaning |
| --- | --- |
| `202 { "id": "<uuid>", "status": "pending", "channels": […], "held_until": null }` | Stored. **Not yet sent.** `status` is `held` (with `held_until`) when it was posted for digesting, and `failed` already if every address was suppressed. |
| `400` | Malformed body. |
| `401` | Missing or wrong bearer token. |
| `422 { "error": "invalid_template" }` | Unknown template, or its required data is missing. |
| `422 { "error": "unreachable_recipient" }` | The recipient has no address for any requested channel. |

Templates: `participant_joined`, `participant_left`, `comment_created`, `event_cancelled`.

### `GET /notifications/:id`

```json
{ "id": "…", "reference": "17", "template": "event_cancelled", "group": "event:3", "status": "delivered",
  "held_until": null, "digest_id": null, "delivered_via": "push", "channels": ["email", "push", "sms"], "run": 1, "last_error": null,
  "created_at": "…", "sent_at": "…", "delivered_at": "…", "failed_at": null,
  "deliveries": [
    { "id": "…", "channel": "email", "status": "bounced", "attempts": 1, "last_error": "mailbox is full", "sent_at": "…", "delivered_at": null, "bounced_at": "…" },
    { "id": "…", "channel": "push", "status": "delivered", "attempts": 1, "last_error": null, "sent_at": "…", "delivered_at": "…", "bounced_at": null }
  ] }
```

For a notification that went out in a digest, `digest_id` names the digest and `deliveries` are the
digest's.

### Operations

| Endpoint | |
| --- | --- |
| `GET /stats` | Notifications by status (as the caller sees them: digests are counted separately, their members individually); per channel, deliveries by status, how many are due and how long the oldest has waited; suppression and webhook counts; the last housekeeping run; this instance's in-flight work; each channel's shared breaker state, current rate, ceiling and tokens, with who last changed the rate and why; and, under `lanes`, this instance's recent measurements and in-flight limit per channel. |
| `GET /suppressions?channel=&limit=` | The suppression list, newest first. |
| `PUT /suppressions` `{ channel, address, reason? }` | Add an address by hand. `201` if added, `200` if it was already there. |
| `DELETE /suppressions?channel=&address=` | Lift a suppression. `204`, or `404` if it was not listed. |
| `GET /dead-letters?limit=&template=&before_failed_at=&before_id=` | Dead letters, newest failure first. `next` in the answer holds the cursor for the following page. |
| `POST /dead-letters/:id/replay` | Replay one. `202` with the notification, or `409` if it is not a dead letter. |
| `POST /dead-letters/replay` `{ limit?, template? }` | Replay many, oldest failure first. |

### `POST /provider/receipts`

For the provider, not for Rails. Authenticated by `X-Pickup-Signature` with
`MAILROOM_RECEIPT_SECRET`. Answers `204` to anything it understood, including duplicates and
messages that are not ours.

### Webhooks (notifier → Rails)

`POST $WEBHOOK_URL` for each of:

| Event | When |
| --- | --- |
| `notification.sent` | The first time a provider accepts it, on any channel. |
| `notification.delivered` | A channel got through. `channel` and `notification.delivered_via` say which. |
| `notification.failed` | The plan is exhausted and nothing got through. |
| `notification.unconfirmed` | A provider took it, nothing else got through, and delivery was never confirmed. |

```json
{
  "id": "<event uuid, stable across retries>",
  "type": "notification.delivered",
  "occurred_at": "2026-01-01T10:00:00.000Z",
  "channel": "push",
  "notification": { "…": "as returned by GET /notifications/:id" }
}
```

The event **type** says what happened. `notification.status` is the notification's overall state at
that moment — still `pending` in a `sent` event.

Signed `X-Pickup-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with
`NOTIFIER_WEBHOOK_SECRET` (`src/signature.ts`; Rails verifies in `Notifier.valid_signature?`).

- **At least once.** Any non-2xx answer, or none, is retried with backoff up to
  `WEBHOOK_MAX_ATTEMPTS`, then abandoned (the row stays in `webhook_events`).
- **Unordered.** `delivered` can arrive before `sent`. Rails only ever moves a notification forwards.

## Layout

| File | |
| --- | --- |
| `migrations/*.sql` | Schema, applied in name order by `migrate()` in `src/db.ts`. |
| `src/store.ts` | Every statement: intake, digests, the plan, fair claiming, settling, verification, suppressions, dead letters, housekeeping, the webhook outbox, stats. The largest file by far; its section comments are the map. |
| `src/worker.ts` | The release / escalate / verify / send / maintain loop, and the measuring and tuning that sets its pace: `SendWindow`, `decideRate`, `decideConcurrency`. |
| `src/channels.ts`, `src/templates.ts` | What a channel is, where a recipient can be reached, and what each channel's content - and a digest's - looks like. |
| `src/provider.ts` | The provider's interface, the HTTP client, and the classification of its failures. |
| `src/rateLimiter.ts`, `src/circuitBreaker.ts` | The state shared between instances, per channel. |
| `src/webhooks.ts` | Delivers the outbox to Rails. |
| `src/backoff.ts`, `src/signature.ts` | Small and pure. |
| `src/app.ts` | Wires everything together (`buildNotifier`) and defines the HTTP routes. |
| `test/helpers.ts` | One Postgres schema per test file; a scriptable `FakeProvider`; a notifier whose loops you step by hand (`worker.tick()`, `drain()`), including two instances on one database. |

## Logs

```
[13:39:05] INFO: holding "comment_created" for user 4 for up to 60000ms, to digest with others for "comment_created:event:3"
[13:40:05] INFO: digest 9b2f…: 3 notifications for "4:comment_created:event:3" go out as one
[13:40:12] INFO: queued "event_cancelled" for user 4 via email -> push -> sms
[13:40:12] INFO: sent email to priya@example.com in 213ms (attempt 1)
[13:40:14] WARN: email to leo@example.com: provider answered 503 - nothing sent, retrying in 412ms
[13:40:17] WARN: email to sam@example.com: provider timeout after 1502ms - delivery UNKNOWN, will ask the provider
[13:40:22] INFO: email to sam@example.com: the provider did accept it (attempt 1)
[13:42:12] INFO: notification 5c1e…: email has not delivered in time, also trying push
[13:42:13] INFO: receipt: msg_4f… delivered
[13:42:30] WARN: sms circuit breaker closed -> open: all instances pause sms sending for 10000ms
[13:43:02] WARN: email rate lowered from 4.5/s to 3.15/s for every instance: the provider rate limited us 3 time(s)
[13:43:17] WARN: email rate raised from 1.54/s to 1.99/s for every instance: healthy (p95 297ms) with work waiting on the rate limit
```

`LOG_LEVEL=debug` adds the quiet ones, `LOG_FORMAT=json` prints every structured field as JSON, and
`LOG=off` silences the service. See `src/logging.ts`.

### Watching the store work

`src/store.ts` logs one line when it is created, so you can see it is loaded:

```
[12:21:52] INFO: store.ts: NotificationStore ready with 40 operations; start with TRACE_STORE=1 to log each one as it runs
```

With `TRACE_STORE=1` it logs every operation as it runs — what it was called with, what came back
and how long it took — including the internal steps a call sets off, so one notification reads as
the chain of things that happened to it:

```
[12:21:52] INFO: store.ts: enqueue({...}) -> pending 72144097 in 6ms
[12:21:52] INFO: store.ts: claim("notifier-4002", "email", 1, 30000) -> 1 row(s) in 2ms
[12:21:53] INFO: store.ts: progress({...}, sent 99995fe4) -> done in 6ms
[12:21:53] INFO: store.ts: markSent("99995fe4-…", "notifier-4002", "msg_aba8…", 10000) -> true in 9ms
[12:21:54] INFO: store.ts: applyOutcome({status, providerMessageId, reference, occurredAt, reason, hard}) -> applied in 5ms
[12:22:03] INFO: store.ts: in the last 11s these ran and found nothing to do - releaseDigests x13, escalateDue x12, claimForVerification x12, dueCounts x11
```

The worker polls several operations about once a second. Those that come back empty are counted
and summed up in one line every ten seconds, as in the last line above, so they do not bury the
rest. Tracing is off by default: at a line per query it is a lot.

## Known limitations

- **No de-duplication on the way in.** Posting the same notification twice queues it twice. The API
  has no way to say "this is a retry of that earlier request". Pinned by the test
  `KNOWN LIMITATION: the same request posted twice is queued twice`.
- **"Exactly once" per channel rests on the provider's promise.** If its search lags longer than
  `lookupSlaMs`, a send that did go out is judged not sent and retried. A worker that is frozen (not
  dead) past its lease and then resumes its send can also produce a duplicate; the send timeout is
  far shorter than the lease to make that unlikely, not impossible.
- **Fallback can double up across channels.** Escalation starts the next channel without stopping
  the previous one, so a slow e-mail and its fallback push can both arrive.
- **Fair, but with no priorities and no deadlines.** Groups take turns; within a group it is first
  come, first served. Nothing can jump the queue, and a message that is no longer worth sending is
  sent anyway.
- **A digest window is fixed, and counted from the first arrival.** There is no "quiet for a while,
  then send": a steady trickle is cut into windows wherever they happen to fall, and a held
  notification cannot be let out early or withdrawn.
- **Digests delay everything in them**, by up to the window. Nothing marks a held notification as
  too urgent to wait; the caller must simply not ask for it to be digested.
- **Fairness is per pass.** Each claim starts again from every group's oldest; there is no memory
  of who was served last, and no weighting. With more groups due than slots, the groups whose
  oldest message has waited longest go first.
- **A crashed instance's sends wait out the lease** (30 s) before anyone looks at them.
- **Webhooks to Rails can be abandoned.** After `WEBHOOK_MAX_ATTEMPTS` Rails is never told, unless it
  asks `GET /notifications/:id`.
- **Suppressions never expire** and are per address, not per user. Someone has to lift them.
- **Tuning is coarse.** One instance's measurements decide the rate for all of them; the thresholds
  are fixed numbers, not learned; and the rate only recovers while there is work pressing on it, so
  after a quiet spell it is still wherever the last bad patch left it. The in-flight limit is per
  instance and forgotten on restart.
- **Every send costs a few extra queries** for the shared limiter and breaker and the suppression
  check. Fine at a few messages a second; at thousands it would need rethinking.
