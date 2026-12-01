# realtime

A WebSocket gateway. Rails tells it what happened; it tells the browsers that care — and helps them
catch up after a dropped connection.

```
npm run dev -w @pickup/realtime     # node --watch, port 4001
npm test -w @pickup/realtime
```

## Concepts

**Channel kinds.** A channel name such as `event:42` belongs to a *kind* declared in
`src/channels.ts`: a name pattern, an `authorize(user, params)` rule, how much history to keep, and
whether presence is on. Today there is one kind, `event`, and it is public to any signed-in user.

**Sequence numbers and epochs.** Every message published to a channel gets the next integer `seq`
for that channel, starting at 1. Numbers only mean something within one *epoch* — one run of the
process — so each run picks a random epoch id and sends it with every `subscribed` frame.

**History and resume.** The gateway keeps the last `history.size` messages per channel for
`history.ttlMs` (50 messages / 5 minutes for `event`). A client that reconnects says
`{ epoch, last_seq }`. If the gateway can prove nothing is missing it replays the gap; otherwise it
answers `resync` and the client must reload its state from Rails. `src/history.ts` has the rules.

**Presence.** For kinds with presence, subscribers learn who else is on the channel and are told as
users arrive and leave. A user with three tabs open is present once.

**Connection rules** (`src/connection.ts`):

| Rule | Behaviour |
| --- | --- |
| Backpressure | `ws.send` never blocks, so a tab that stops reading makes frames pile up in memory. Past `maxBufferedBytes` the connection is closed with `1013`. |
| Inbound rate limit | A token bucket per connection. Excess frames get `error: rate_limited`; persistent offenders are closed with `4429`. |
| Token lifetime | `token_expiring` is sent `tokenWarningMs` before the token's `exp`; at `exp` the connection is closed with `4401` unless the client presented a fresh token with an `auth` frame. |
| Limits | At most `maxSubscriptions` channels per connection and `maxConnectionsPerUser` sockets per user (the next upgrade gets `429`). |
| Heartbeat | Sockets that miss a ping are terminated. |
| Shutdown | Clients get `{ type: "reconnect", after_ms }` with a random delay, then close code `1012`. |

**No awaits in the hub.** `src/hub.ts` is synchronous on purpose. Because Node runs one callback at
a time, "read the current seq, replay, start live delivery" cannot interleave with a publish. That is
what makes resume free of gaps and duplicates — and it is easy to break by adding an `await`.

## HTTP API (for Rails)

`POST /publish` — `Authorization: Bearer $INTERNAL_API_TOKEN`

```json
{ "channel": "event:42", "event": "comment.created", "data": { "id": 7, "body": "..." } }
```

| Status | Meaning |
| --- | --- |
| `200 { "seq": 12, "delivered": 3 }` | Message 12 on that channel, written to 3 sockets. `delivered: 0` is normal: nobody had the page open (the message is still kept for replay). |
| `400` | Malformed body. |
| `401` | Missing or wrong bearer token. |
| `422 { "error": "unknown_channel" }` | The name matches no channel kind. |

`GET /health` — public. `GET /stats` — bearer token; connection, replay, resync and drop counters.

## WebSocket protocol (for browsers)

Connect to `ws://localhost:4001/ws?token=<JWT>`. The token is issued by Rails
(`Realtime.token_for`): HS256, `sub` = user id, must have `exp`. A bad token gets `401` on upgrade.

| Direction | Frame |
| --- | --- |
| → | `{ "type": "subscribe", "channel": "event:42" }` — add `"epoch"` and `"last_seq"` to resume |
| ← | `{ "type": "subscribed", "channel": "event:42", "epoch": "…", "seq": 12, "members": [{ "id": "1", "name": "Maya" }] }` |
| ← | `{ "type": "message", "channel": "event:42", "seq": 13, "event": "comment.created", "data": {…}, "sent_at": "…" }` |
| ← | `{ "type": "resync", "channel": "event:42" }` — what you missed cannot be replayed; reload from Rails |
| ← | `{ "type": "presence", "channel": "event:42", "joined": [{…}], "left": [], "count": 3 }` |
| → | `{ "type": "unsubscribe", "channel": "event:42" }` → `{ "type": "unsubscribed", … }` |
| ← | `{ "type": "token_expiring", "expires_in_ms": 60000 }` |
| → | `{ "type": "auth", "token": "<fresh JWT, same user>" }` → `{ "type": "authenticated", "expires_in_ms": … }` |
| ← | `{ "type": "reconnect", "after_ms": 1800 }` — the server is restarting |
| → / ← | `{ "type": "ping" }` / `{ "type": "pong" }` |
| ← | `{ "type": "error", "code": "…", "message": "…" }` |

Error codes: `forbidden`, `too_many_subscriptions`, `rate_limited`, `unauthorized`, `bad_frame`,
`unknown_type`. Close codes: `1012` restart, `1013` slow consumer, `4401` token expired,
`4429` rate limited.

After `subscribed`, a resuming client receives either the replayed messages (in order, then live
traffic) or one `resync`. The browser side of all this is `web/app/assets/javascripts/live.js`.

## Layout

| File | |
| --- | --- |
| `src/channels.ts` | Channel kinds: naming, authorisation, history and presence settings. |
| `src/history.ts` | Sequence numbers, the replay buffer, and when a resume is possible. |
| `src/hub.ts` | Subscriptions, presence and fan-out. Pure and synchronous. |
| `src/connection.ts` | One socket and the rules it must follow. |
| `src/auth.ts` | Browser token and internal token checks. |
| `src/app.ts` | Fastify routes, the WebSocket upgrade, frame handling, shutdown. |
| `test/helpers.ts` | A real server on a random port and a `TestClient` that queues frames. |

## Logs

One line per thing that happened, plus one per HTTP request:

```
[13:40:12] INFO: ws connected: Maya (2 connections open)
[13:40:12] INFO: ws subscribed: Maya -> event:1 at #6 (2 subscribers)
[13:40:12] INFO: publish comment.created -> event:1 #7 (2 subscribers)
[13:40:19] WARN: ws subscribe refused for Maya: user:99
[13:40:25] INFO: ws subscribed: Leo -> event:1 at #9 (2 subscribers), replayed 2 messages
[13:40:31] INFO: ws disconnected: Maya, code 1001 (1 connection open)
```

`LOG_LEVEL=debug` adds the quiet ones, `LOG_FORMAT=json` prints every structured field as JSON, and
`LOG=off` silences the service. See `src/logging.ts`.

## Known limitations

- **State is in memory, single instance.** Subscriptions, presence, history and sequence numbers live
  in this process. A restart starts a new epoch (every client resyncs), and two instances would not
  see each other's subscribers or agree on sequence numbers.
- **History is short and best-effort.** Outside the retained window the answer is `resync`. Nothing
  here is a record of truth; Rails is.
- **Only public channels.** Every existing kind lets any signed-in user subscribe. There is no
  channel that belongs to one user, and the history and presence machinery has never had to keep
  anything private.
- **Presence flickers.** A page reload is a departure followed by an arrival.
- **Per-channel counters are never freed.** A channel's sequence counter stays for the life of the
  process, even after its last subscriber left.
