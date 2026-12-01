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
      │   POST /publish│           │POST     │ signed webhook:
      │                │           │/notifications   sent / failed
      │                ▼           ▼         │
      │   ┌─────────────────────┐ ┌──────────┴────────────┐
      └──▶│ services/realtime   │ │ services/notifier      │──▶ fake e-mail provider
 WebSocket│ WebSocket gateway   │ │ durable queue + worker │    (slow, flaky, in-memory outbox)
          │ history · presence  │ │ own Postgres database  │
          └─────────────────────┘ └───────────────────────┘
```

| Part | Tech | Port | What it does |
| --- | --- | --- | --- |
| [`web/`](web) | Rails 8.1, Postgres, Solid Queue, Minitest | 3000 | The product: accounts, events, joining, comments. Server-rendered HTML. Tracks what happened to every e-mail it asked for. |
| [`services/realtime/`](services/realtime/README.md) | Node, TypeScript, Fastify, `ws` | 4001 | Pushes live updates to open event pages. Rails publishes over HTTP; browsers subscribe over WebSocket. Numbers every message so reconnecting clients can resume, tracks who is on a page, and polices slow or noisy connections. |
| [`services/notifier/`](services/notifier/README.md) | Node, TypeScript, Fastify, `pg` | 4002 | Accepts notifications into a Postgres-backed queue and delivers them in the background through a deliberately unreliable fake provider — with leases, retries with backoff, a rate limit and a circuit breaker — then reports each outcome to Rails by signed webhook. |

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

That installs gems and npm packages, creates the databases, seeds the app, and starts all four
processes (Rails, the job worker and both Node services) in one terminal. Open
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

To run the processes separately (useful when you want to stop one of them), look at the four
commands at the bottom of [`bin/dev`](bin/dev).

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
`pickup_notifier_development` (the notifier's queue, with its own migrations in
`services/notifier/migrations`). The notifier reads the same `DB_*` variables as Rails. Its tests use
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

**Rails → notifier.** Every e-mail starts as a `Notification` row in Rails. `DeliverNotificationJob`
posts it to `POST /notifications`; the notifier stores it and answers `202 queued` straight away.
Its worker then delivers it in the background. Templates live in the notifier
(`services/notifier/src/templates.ts`).

**Notifier → Rails.** When a notification is finally sent, or the notifier gives up on it, the
notifier posts a signed webhook to `POST /internal/notification_events`
(`Internal::NotificationEventsController`), and Rails updates the `Notification` to `sent` or
`failed`. Webhooks are delivered at least once and in no particular order.

Both services document their API and their **known limitations** in their own README. Read those.

## Watching and breaking things

The notifier's e-mail provider is fake but behaves like a real one on a bad day: it is slow, it
sometimes fails, and it occasionally delivers an e-mail without ever answering. You can see what was
"delivered" and change how badly it behaves while everything is running:

```bash
curl -s -H "Authorization: Bearer dev-internal-token" localhost:4002/outbox
```

```bash
curl -s -X PUT -H "Authorization: Bearer dev-internal-token" -H "Content-Type: application/json" -d '{"failureRate": 0.5, "ghostRate": 0.2}' localhost:4002/chaos
```

Both Node services log what they are doing, which is the quickest way to see a failure as it
happens — a publish that reached nobody, or the provider timing out after delivering:

```
[13:40:12] INFO: publish comment.created -> event:1 #7 (2 subscribers)
[13:40:12] INFO: queued "comment_created" to sam@example.com
[13:40:13] WARN: "comment_created" to sam@example.com: provider never answered after 1502ms - delivery UNKNOWN, retrying in 640ms
[13:40:14] INFO: sent "comment_created" to sam@example.com in 212ms (attempt 2)
[13:40:14] INFO: webhook notification.sent delivered (attempt 1)
```

`GET /stats` on either service (with the bearer token) shows queue depth, breaker state, connection
counts and the like.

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
| `NOTIFIER_URL` | `http://localhost:4002` | web |
| `NOTIFIER_WEBHOOK_SECRET` | `dev-notifier-webhook-secret` | web, notifier |
| `WEBHOOK_URL` | `http://localhost:3000/internal/notification_events` | notifier |
| `INTERNAL_API_TOKEN` | `dev-internal-token` | web, realtime, notifier |
| `REALTIME_JWT_SECRET` | `dev-realtime-jwt-secret` | web, realtime |
| `PROVIDER_FAILURE_RATE`, `PROVIDER_GHOST_RATE`, `PROVIDER_MIN_LATENCY_MS`, `PROVIDER_MAX_LATENCY_MS`, `PROVIDER_TIMEOUT_MS` | `0.15`, `0.05`, `30`, `400`, `1500` | notifier |

The notifier's worker, rate-limit, breaker and webhook settings, and the gateway's limits, are listed
with their defaults in `services/notifier/src/config.ts` and `services/realtime/src/config.ts`.
| `LOG` (`off` to silence), `LOG_LEVEL`, `LOG_FORMAT` (`json`) | on, `info`, pretty | realtime, notifier |
