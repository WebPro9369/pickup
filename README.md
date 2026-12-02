# Pickup

Pickup lets people post sports meetups — *"basketball this Sunday, need 6 more players"* — and lets
others join and sort out the details in a discussion thread.

This repository is the starting point for a take-home exercise. **Your task is described in
[TASK.md](TASK.md).** This file explains how the system works and how to run it.

## What's in here

```
                    ┌───────────────────────────┐
   browser ───────▶ │ web/   Rails 8 + Postgres  │  users, events, participations, comments,
      │             │        Solid Queue jobs    │  notifications (delivery status)
      │             └──┬───────────┬─────────▲───┘
      │   POST /publish│           │POST     │ signed webhooks:
      │                │           │/notifications   sent / delivered / bounced / failed
      │                ▼           ▼         │
      │   ┌─────────────────────┐ ┌──────────┴────────────┐  send, look up   ┌────────────────────┐
      └──▶│ services/realtime   │ │ services/notifier  ×2  │ ───────────────▶ │ services/mailroom   │
 WebSocket│ WebSocket gateway   │ │ durable queue, workers │ ◀─────────────── │ pretend e-mail API  │
          │ history · presence  │ │ shared limit + breaker │  signed receipts │ (the outside world) │
          └─────────────────────┘ └───────────────────────┘                  └────────────────────┘
```

| Part | Tech | Port | What it does |
| --- | --- | --- | --- |
| [`web/`](web) | Rails 8.1, Postgres, Solid Queue, Minitest | 3000 | The product: accounts, events, joining, comments. Server-rendered HTML. Tracks what happened to every e-mail it asked for. |
| [`services/realtime/`](services/realtime/README.md) | Node, TypeScript, Fastify, `ws` | 4001 | Pushes live updates to open event pages. Rails publishes over HTTP; browsers subscribe over WebSocket. Numbers every message so reconnecting clients can resume, tracks who is on a page, and polices slow or noisy connections. |
| [`services/notifier/`](services/notifier/README.md) | Node, TypeScript, Fastify, `pg` | 4002, 4003 | Accepts notifications with a plan — e-mail, then push, then SMS — into a Postgres-backed queue and carries them out in the background, as **two instances** that share the queue and, per channel, one rate limit and one circuit breaker. Tunes its own sending rate to what the provider will take. Queues fairly between events, digests bursts into one message, falls back between channels, never retries a send whose outcome is unknown without asking the provider first, keeps a suppression list and a replayable dead-letter list, cleans up after itself, and reports every step to Rails by signed webhook. |
| [`services/mailroom/`](services/mailroom/README.md) | Node, TypeScript, Fastify | 4010 | **Not part of the product.** A local stand-in for a third-party messaging API (e-mail, push, SMS): rate limited per channel, slow, sometimes failing, sometimes accepting a message without answering, with hard and soft bounces, eventually-consistent search and unreliable delivery receipts. No account or network needed. |

Rails never calls the Node services during a web request. Model callbacks enqueue jobs
(`web/app/jobs`) and the jobs make the HTTP calls through small clients in `web/app/services`.

## Running it

You need:

- **Ruby 3.3+** and Bundler
- **Node.js 22.18+** (24 recommended). The services are TypeScript run directly by Node — there is no build step.
- **PostgreSQL 14+**

Then, from the repository root:

```bash
bin/dev
```

That installs gems and npm packages, creates the databases, seeds the app, and starts all six
processes (Rails, the job worker, the realtime gateway, two notifier instances and the pretend
e-mail provider) in one terminal. Open
<http://localhost:3000> and sign in as `maya@example.com` / `password` (every seeded account uses
that password; see `web/db/seeds.rb`).

Other commands:

| Command | What it does |
| --- | --- |
| `bin/setup` | Install dependencies and prepare the databases, without starting anything. |
| `bin/test` | Run everything: Rails tests, Node tests and the TypeScript type check. |
| `cd web && bin/rails test test/models/event_test.rb` | Run part of the Rails suite. |
| `npm test -w @pickup/notifier` | Run one Node service's tests. |
| `cd web && bin/rubocop` | Ruby lint. |

To run the processes separately (useful when you want to stop or `kill -9` one of them), look at
the six commands at the bottom of [`bin/dev`](bin/dev).

### Postgres

By default Rails connects to a local Postgres over the default socket as your OS user, which is what
Homebrew (`brew install postgresql@16 && brew services start postgresql@16`) and Postgres.app give
you. If you'd rather use Docker:

```bash
docker compose up -d
```

```bash
cp .env.example .env
```

`bin/setup`, `bin/dev` and `bin/test` read `.env` if it exists.

There are two databases per environment: `pickup_development` (Rails, including its job queue) and
`pickup_notifier_development` (the notifier's queue and the state its instances share, with its own
migrations in `services/notifier/migrations`). The notifier reads the same `DB_*` variables as Rails. Its tests use
`pickup_notifier_test` and create it on first run. Note that Node connects over TCP to `localhost`
where Rails defaults to the Unix socket; a stock local Postgres accepts both.

## How the pieces talk

**Rails → realtime.** `Realtime.publish(channel:, event:, data:)` posts to `POST /publish` with a
shared bearer token. The gateway gives the message the next sequence number on its channel, keeps it
for a while, and forwards it to every WebSocket subscribed to that channel. Today there is one kind
of channel, `event:<id>`, carrying `comment.created`, `roster.changed` and `event.cancelled`.

**Browser → realtime.** The event page embeds a short-lived JWT (`Realtime.token_for(user)`, HS256,
signed with a secret both sides know). `web/app/assets/javascripts/live.js` opens a WebSocket with
it and subscribes to the page's channel. When the connection drops it reconnects and says where it
left off; the gateway replays what it missed, or tells it to `resync`, in which case the page
re-fetches its state from Rails. Before the token expires the page gets a fresh one from
`GET /realtime_token`.

**Rails → notifier.** Everything we tell a user starts as a `Notification` row in Rails.
`DeliverNotificationJob` posts it to `POST /notifications` on one of the notifier instances, picked
at random, with every address the user has (e-mail, phone, push token), a plan
(`Notification::PLANS` — most things are e-mail only; a cancelled event goes e-mail → push → SMS
with two minutes between), and the event as its `group`, so that one busy event cannot delay
everyone else's. Comment notifications also ask to be **digested**: the notifier holds them for a
minute (`COMMENT_DIGEST_SECONDS`) and sends each person one message per event, however many comments
arrived. The notifier stores it and answers `202` straight away. Templates live in the
notifier (`services/notifier/src/templates.ts`).

**Notifier → mailroom.** A worker on either instance sends each channel's message to the provider,
tagged with its delivery id. The provider answers `202` (accepted, not yet delivered), refuses, rate
limits, or says nothing at all. When it says nothing the notifier does not guess: it searches the
provider for that id before deciding whether to retry.

**Mailroom → notifier.** Some time later the provider posts a signed delivery receipt — delivered or
bounced — to whichever notifier instance it reaches. Receipts can be late, duplicated or missing, so
the notifier also asks when one is overdue.

**Notifier → Rails.** Each step — `sent`, then `delivered` (and by which channel) or `failed` (and
why, channel by channel) — is posted as a signed webhook to `POST /internal/notification_events` (`Internal::NotificationEventsController`),
and Rails moves the `Notification` forward. Webhooks are delivered at least once and in no
particular order.

Each service documents its API and its **known limitations** in its own README. Read those — and
read mailroom's the way you would read a vendor's documentation.

## Watching and breaking things

The e-mail provider (mailroom) behaves like a real one on a bad day: it is slow, it sometimes fails,
it bounces the odd message, and it occasionally accepts an e-mail without ever answering. You can see
what was really delivered and change how badly it behaves while everything is running:

```bash
curl -s -H "Authorization: Bearer dev-mailroom-key" localhost:4010/inbox
```

```bash
curl -s -X PUT -H "Authorization: Bearer dev-mailroom-key" -H "Content-Type: application/json" -d '{"failureRate": 0.5, "ghostRate": 0.2}' localhost:4010/chaos
```

`GET localhost:4010/stats` counts what the provider accepted, refused and rate limited, per channel.
Mail to anything `@invalid.test` is always rejected and to anything `@bounce.test` always bounces;
push tokens and phone numbers have equivalents (see mailroom's README).

The notifier has its own operator endpoints, on either instance, with the internal token: the
suppression list (`GET /suppressions`), and notifications nothing could deliver, which can be
replayed (`GET /dead-letters`, `POST /dead-letters/replay`).

All the Node services log what they are doing, which is the quickest way to see a failure as it
happens — a publish that reached nobody, or the provider timing out after delivering:

```
[13:40:12] INFO: publish comment.created -> event:1 #7 (2 subscribers)
[13:40:12] INFO: queued "comment_created" to sam@example.com
[13:40:13] WARN: "comment_created" to sam@example.com: provider timeout after 1502ms - delivery UNKNOWN, will ask the provider
[13:40:18] INFO: "comment_created" to sam@example.com: the provider did accept it (attempt 1)
[13:40:18] INFO: webhook notification.sent delivered (attempt 1)
[13:40:19] INFO: receipt: msg_4f… delivered
```

`GET /stats` on the realtime gateway and on each notifier instance (with the internal bearer token)
shows queue depth, the shared breaker and rate limit, connection counts and the like.

Run with `LOG_LEVEL=debug` for more, `LOG_FORMAT=json` for machine-readable lines with every
structured field, or `LOG=off` for silence.

Background jobs live in Postgres (`solid_queue_*` tables). `SolidQueue::Job`,
`SolidQueue::FailedExecution` and friends are ordinary Active Record models you can inspect from
`cd web && bin/rails console`.

## Configuration

Everything has a development default, so you don't need to set any of these.

| Variable | Default | Used by |
| --- | --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` | local socket, OS user | web |
| `REALTIME_URL` / `REALTIME_PUBLIC_URL` | `http://localhost:4001` / `ws://localhost:4001` | web |
| `NOTIFIER_URLS` | `http://localhost:4002,http://localhost:4003` | web |
| `NOTIFIER_WEBHOOK_SECRET` | `dev-notifier-webhook-secret` | web, notifier |
| `COMMENT_DIGEST_SECONDS` | `60` | web |
| `TRACE_STORE` | off; `1` logs every operation in the notifier's `src/store.ts` as it runs | notifier |
| `WEBHOOK_URL` | `http://localhost:3000/internal/notification_events` | notifier |
| `INTERNAL_API_TOKEN` | `dev-internal-token` | web, realtime, notifier |
| `REALTIME_JWT_SECRET` | `dev-realtime-jwt-secret` | web, realtime |
| `MAILROOM_URL`, `MAILROOM_API_KEY`, `MAILROOM_RECEIPT_SECRET` | `http://localhost:4010`, `dev-mailroom-key`, `dev-mailroom-receipt-secret` | notifier, mailroom |
| `MAILROOM_RECEIPT_URLS` | both notifier instances' `/provider/receipts` | mailroom |
| `LOG` (`off` to silence), `LOG_LEVEL`, `LOG_FORMAT` (`json`) | on, `info`, pretty | realtime, notifier, mailroom |

The notifier's worker, rate-limit, breaker and webhook settings, the gateway's limits and the
provider's behaviour are listed with their defaults in each service's `src/config.ts`.
