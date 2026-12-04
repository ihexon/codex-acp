# Codex Cloud settings extension

Enable `CODEX_ACP_CLOUD_SETTINGS=1` only when the ACP connection is owned by
Codex Cloud's authenticated backend. In this deployment the adapter accepts ACP v2. It uses the same App Server connection as chat.

Send `_codexCloud/settings` with a `method` and its `params`. The response is
the App Server result for that operation.

| Method | Parameters |
| --- | --- |
| `skills/list` | Optional `cwds` and `forceReload` |
| `skills/config/write` | Absolute `path` and boolean `enabled` |
| `config/read` | Optional `includeLayers` |
| `config/batchWrite` | `expectedVersion` and replacement edits to `mcp_servers`, `model`, or `model_reasoning_effort` in the default user configuration |
| `config/mcpServer/reload` | No parameters |
| `mcpServerStatus/list` | Optional `cursor` and `limit` |
| `mcpServer/oauth/login` | Server `name` |
| `model/list` | Optional `cursor`, `limit` and `includeHidden` |

The extension returns method-not-found when disabled and invalid-params for
unsupported operations or arguments. App Server errors remain request errors.
Use a fresh configuration version after an edit conflict. The caller owns Bot
authorization and must protect any credentials returned by the settings methods.


## Cloud conversation profile

Cloud owns a single ACP v2 connection for each Bot. It sends `session/new` or
`session/resume` before `session/prompt`. The session ID identifies the Codex
thread. A UUID v4 idempotency key is also the persisted Codex client message ID
in this profile. A prompt receipt confirms insertion. The agent streams the
reply and the final session state independently through `session/update`.
Cloud uses the original message ID when recovering an unknown delivery.

The `codexCloud/webChat` metadata on session creation selects the WebChat
thread source and paginated history. `codexCloud/model` selects its starting
model. Cloud may supply per-turn model, effort and collaboration mode in
`codexCloud/turn`. Content blocks that reference managed files, skills or
mentions preserve the validated Codex input in `codexCloud/input`. Streamed
agent text carries `codexCloud/turnId` so Cloud can associate the ACP message
with the same turn in the paginated history.

For a stop or steer tied to a specific turn, Cloud sends
`_codexCloud/turnControl` with `action`, `sessionId` and `turnId`. A steer
also carries `clientUserMessageId` and `input`. Codex checks the expected
turn ID atomically and acknowledges the operation. A stale request leaves
the next turn running.
