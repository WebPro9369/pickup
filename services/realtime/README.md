# realtime

A small WebSocket gateway. Rails tells it what happened; it tells the browsers that care.

```
npm run dev -w @pickup/realtime     # node --watch, port 4001
npm test -w @pickup/realtime
```

## HTTP API (for Rails)

`POST /publish` — `Authorization: Bearer $INTERNAL_API_TOKEN`

```json
{ "channel": "event:42", "event": "comment.created", "data": { "id": 7, "body": "..." } }
```

| Status | Meaning |
| --- | --- |
| `200 { "delivered": 3 }` | Written to 3 sockets. `0` is normal: nobody had the page open. |
| `400` | Malformed body. |
| `401` | Missing or wrong bearer token. |
| `422 { "error": "unknown_channel" }` | The channel name isn't one the gateway knows. |

`GET /health` — `{ "status": "ok", "connections": 2, "channels": 1, "subscriptions": 2 }`

## WebSocket protocol (for browsers)

Connect to `ws://localhost:4001/ws?token=<JWT>`. The token is issued by Rails
(`Realtime.token_for`): HS256, `sub` = user id, must have `exp`. A bad token gets `401` on upgrade.

| Direction | Frame |
| --- | --- |
| → | `{ "type": "subscribe", "channel": "event:42" }` |
| ← | `{ "type": "subscribed", "channel": "event:42" }` |
| → | `{ "type": "unsubscribe", "channel": "event:42" }` |
| ← | `{ "type": "message", "channel": "event:42", "event": "comment.created", "data": {…}, "sent_at": "…" }` |
| ← | `{ "type": "error", "code": "forbidden" \| "bad_frame" \| "unknown_type", "message": "…" }` |
| → / ← | `{ "type": "ping" }` / `{ "type": "pong" }` |

## Layout

| File | |
| --- | --- |
| `src/hub.ts` | Who is subscribed to what. Pure, no I/O. |
| `src/channels.ts` | Which channel names exist and who may subscribe. |
| `src/auth.ts` | Browser token and internal token checks. |
| `src/app.ts` | Fastify routes and the WebSocket upgrade. |

## Logs

One line per thing that happened, plus one per HTTP request:

```
[13:40:12] INFO: ws connected: Maya (2 connections open)
[13:40:12] INFO: ws subscribed: Maya -> event:1 (2 subscribers)
[13:40:12] INFO: publish comment.created -> event:1 (2 subscribers)
[13:40:19] WARN: ws subscribe refused for Maya: user:99
[13:40:31] INFO: ws disconnected: Maya, code 1001 (1 connection open)
```

`LOG_LEVEL=debug` adds the quiet ones, `LOG_FORMAT=json` prints every structured field as JSON, and
`LOG=off` silences the service. See `src/logging.ts`.

## Known limitations

- **At-most-once, no history.** A message goes to whoever is connected at that instant. Clients that
  are offline, reconnecting or mid-page-load miss it, and there is no replay.
- **State is in memory, single instance.** Subscriptions live in this process. A restart drops every
  connection, and two instances would not see each other's subscribers.
- **Only public channels.** Any signed-in user may subscribe to any `event:<id>` channel; there is no
  notion of a channel that belongs to one user.
- **Tokens are checked at connect time only.** A socket stays open after its token expires.
