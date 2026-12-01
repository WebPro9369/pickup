# Pickup

Pickup lets people post sports meetups — *"basketball this Sunday, need 6 more players"* — and lets
others join and sort out the details in a discussion thread.

This repository is the starting point for a take-home exercise. **Your task is described in
[TASK.md](TASK.md).** This file explains how the system works and how to run it.

## What's in here

```
                    ┌──────────────────────────┐
   browser ───────▶ │ web/   Rails 8 + Postgres │  users, events, participations, comments
      │             │        Solid Queue jobs   │
      │             └───────┬──────────┬────────┘
      │       POST /publish │          │ POST /notifications
      │                     ▼          ▼
      │   ┌─────────────────────┐  ┌──────────────────────┐
      └──▶│ services/realtime   │  │ services/notifier     │──▶ fake e-mail provider
 WebSocket│ WebSocket gateway   │  │ renders + sends mail  │    (slow, flaky, in-memory outbox)
          └─────────────────────┘  └──────────────────────┘
```

| Part | Tech | Port | What it does |
| --- | --- | --- | --- |
| [`web/`](web) | Rails 8.1, Postgres, Solid Queue, Minitest | 3000 | The product: accounts, events, joining, comments. Server-rendered HTML. |
| [`services/realtime/`](services/realtime/README.md) | Node, TypeScript, Fastify, `ws` | 4001 | Pushes live updates to open event pages. Rails publishes over HTTP; browsers subscribe over WebSocket. |
| [`services/notifier/`](services/notifier/README.md) | Node, TypeScript, Fastify | 4002 | Renders e-mail templates and sends them through a deliberately unreliable fake provider. |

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

That installs gems and npm packages, creates and seeds the database, and starts all four
processes (Rails, the job worker and both Node services) in one terminal. Open
<http://localhost:3000> and sign in as `maya@example.com` / `password` (every seeded account uses
that password; see `web/db/seeds.rb`).

Other commands:

| Command | What it does |
| --- | --- |
| `bin/setup` | Install dependencies and prepare the database, without starting anything. |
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

## How the pieces talk

**Rails → realtime.** `Realtime.publish(channel:, event:, data:)` posts to `POST /publish` with a
shared bearer token. The gateway forwards the message to every WebSocket subscribed to that channel.
Today there is one kind of channel, `event:<id>`, carrying `comment.created`, `roster.changed` and
`event.cancelled`.

**Browser → realtime.** The event page embeds a short-lived JWT (`Realtime.token_for(user)`, HS256,
signed with a secret both sides know). `web/app/assets/javascripts/live.js` opens a WebSocket with
it and subscribes to the page's channel.

**Rails → notifier.** `Notifier.deliver(user:, template:, data:)` posts to `POST /notifications`.
The notifier renders the template and waits for the provider's answer: `202` sent, `502` provider
refused, `504` provider did not answer in time. Templates live in the notifier
(`services/notifier/src/templates.ts`).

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
[13:40:12] INFO: publish comment.created -> event:1 (2 subscribers)
[13:40:12] INFO: sending "comment_created" to sam@example.com
[13:40:13] WARN: 504 "comment_created" to sam@example.com: provider never answered after 1502ms - delivery UNKNOWN
```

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
| `INTERNAL_API_TOKEN` | `dev-internal-token` | web, realtime, notifier |
| `REALTIME_JWT_SECRET` | `dev-realtime-jwt-secret` | web, realtime |
| `PROVIDER_FAILURE_RATE`, `PROVIDER_GHOST_RATE`, `PROVIDER_MIN_LATENCY_MS`, `PROVIDER_MAX_LATENCY_MS`, `PROVIDER_TIMEOUT_MS` | `0.15`, `0.05`, `30`, `400`, `1500` | notifier |
| `LOG` (`off` to silence), `LOG_LEVEL`, `LOG_FORMAT` (`json`) | on, `info`, pretty | realtime, notifier |
