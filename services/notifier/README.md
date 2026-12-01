# notifier

Turns "tell this user about that" into an e-mail: renders a template and hands the result to an
e-mail provider.

```
npm run dev -w @pickup/notifier     # node --watch, port 4002
npm test -w @pickup/notifier
```

Every endpoint except `/health` needs `Authorization: Bearer $INTERNAL_API_TOKEN`.

## API

`POST /notifications`

```json
{
  "to": { "user_id": 1, "email": "maya@example.com", "name": "Maya" },
  "template": "participant_joined",
  "data": { "participant_name": "Sam", "event_title": "Sunday morning basketball" }
}
```

The request is held open while the provider is called.

| Status | Meaning |
| --- | --- |
| `202 { "id": "ntf_…", "status": "sent" }` | The provider accepted the e-mail. |
| `400` | Malformed body. |
| `401` | Missing or wrong bearer token. |
| `422 { "error": "invalid_template" }` | Unknown template, or its required data is missing. |
| `502 { "error": "provider_unavailable" }` | The provider refused. Nothing was sent. |
| `504 { "error": "provider_timeout" }` | The provider didn't answer within `PROVIDER_TIMEOUT_MS`. **The e-mail may or may not have been sent.** |

Templates: `participant_joined`, `participant_left`, `comment_created`, `event_cancelled`
(see `src/templates.ts`).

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

Treat the provider's behaviour as a given — it is what the outside world looks like. Everything
around it is fair game.

## Logs

Each notification logs what was attempted and how the provider answered — the `504` case is the one
worth watching, because it means the e-mail may well have gone out anyway:

```
[13:40:12] INFO: sending "participant_joined" to maya@example.com
[13:40:12] INFO: 202 "participant_joined" to maya@example.com sent in 213ms
[13:40:14] WARN: 502 "comment_created" to leo@example.com: provider refused after 39ms - nothing sent
[13:40:17] WARN: 504 "event_cancelled" to sam@example.com: provider never answered after 1502ms - delivery UNKNOWN
```

`LOG_LEVEL=debug` adds the quiet ones, `LOG_FORMAT=json` prints every structured field as JSON, and
`LOG=off` silences the service. See `src/logging.ts`.

## Known limitations

- **No de-duplication.** Posting the same notification twice sends two e-mails. The API has no way
  to say "this is a retry of that earlier request".
- **No retries, no queue.** One request is one attempt against the provider. If it fails, the caller
  finds out and that's it.
- **State is in memory, single instance.** The outbox and chaos settings vanish on restart.
- **Synchronous.** The caller waits for the provider, so provider latency is caller latency.
