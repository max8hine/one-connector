# Client Migration Handover: OpenAI-Only Tunnel API

OneConnector's Tunnel API (`127.0.0.1:4310` / Cloudflare Tunnel) now serves **only OpenAI-compatible `/v1/*` endpoints** with a unified `{ error: { message, type, param, code } }` error envelope. Legacy native routes have been removed with no backward-compatibility aliases.

> `/health` (passive probe) and loopback-only `/admin/*` (`127.0.0.1:4311`, including `/admin/playground/stream`) are unchanged.

## Route Mapping (Old → New)

| Removed Route                    | New Endpoint                                                                              | Key Changes                                                                                                                                                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/stream`           | `POST /v1/chat/completions`                                                               | Use standard `{ model, messages, stream, stream_options: { include_usage } }`. SSE streams `chat.completion.chunk` ending in `data: [DONE]`. Session ID comes back in the `X-Session-Id` response header; pass `X-Session-Id` on follow-up turns.              |
| `GET /v1/models`                 | `GET /v1/models`                                                                          | Unchanged; now also advertises `AGY_IMAGE_MODEL` when configured.                                                                                                                                                                                              |
| _(none)_                         | `GET /v1/models/:model`                                                                   | **New.** Retrieves a single model object or `404 model_not_found`.                                                                                                                                                                                             |
| `POST /v1/images/generate`       | `POST /v1/images/generations`                                                             | Replace `{ provider, prompt, aspectRatio }` with `{ model?, prompt, size?, n?, response_format? }`. Returns JSON `{ created, data: [{ b64_json }] }` instead of raw binary bytes.                                                                              |
| `POST /v1/audio/speech`          | `POST /v1/audio/speech`                                                                   | Unchanged (already OpenAI-compatible).                                                                                                                                                                                                                         |
| `GET /v1/sessions`               | `GET /v1/conversations`                                                                   | Returns `{ object: "list", data: Conversation[], first_id, last_id, has_more }` (actor-scoped connector extension matching OpenAI's list envelope).                                                                                                            |
| _(none)_                         | `POST /v1/conversations`                                                                  | **New.** Creates an empty conversation (`{ id, object: "conversation", created_at, metadata }`).                                                                                                                                                               |
| `GET /v1/sessions/:sessionId`    | `GET /v1/conversations/:conversation_id` + `GET /v1/conversations/:conversation_id/items` | Metadata (`title`, `provider`, `in_progress`, `request_count`, `total_input_tokens`, `total_output_tokens`, `updated_at`) lives in `conversation.metadata` as strings. Ordered messages live at `/items` (`input_text` / `output_text`, `status: "in_progress" | "completed" | "incomplete"`). |
| `DELETE /v1/sessions/:sessionId` | `DELETE /v1/conversations/:conversation_id`                                               | Returns `{ id, object: "conversation.deleted", deleted: true }`.                                                                                                                                                                                               |

## Error Envelope Changes

Every `/v1/*` error (auth, cutoff, rate limit, body limit, prompt guard, validation, provider error) now returns:

```json
{
  "error": {
    "message": "Human-readable message",
    "type": "invalid_request_error | authentication_error | permission_error | rate_limit_error | server_error",
    "param": "field_name_or_null",
    "code": "snake_case_code"
  }
}
```

Key code mappings:

| Old Code                | New `error.code`                               | HTTP  |
| ----------------------- | ---------------------------------------------- | ----- |
| `UNAUTHORIZED`          | `invalid_api_key`                              | `401` |
| `FORBIDDEN`             | `forbidden`                                    | `403` |
| `UNSAFE_PROMPT`         | `unsafe_prompt`                                | `403` |
| `SESSION_NOT_FOUND`     | `session_not_found` / `conversation_not_found` | `404` |
| `UNKNOWN_PROVIDER`      | `model_not_found`                              | `404` |
| `SESSION_BUSY`          | `session_busy`                                 | `409` |
| `PAYLOAD_TOO_LARGE`     | `request_too_large`                            | `413` |
| `NO_IMAGE_GENERATED`    | `no_image_generated`                           | `422` |
| `RATE_LIMITED`          | `rate_limit_exceeded`                          | `429` |
| `BUSY`                  | `busy`                                         | `429` |
| `CUTOFF`                | `cutoff`                                       | `503` |
| `CANCELLED`             | `cancelled`                                    | `503` |
| `TIMEOUT`               | `timeout`                                      | `504` |
| `PROVIDER_ERROR`        | `provider_error`                               | `502` |
| `IMAGE_GEN_UNSUPPORTED` | `image_gen_unsupported`                        | `400` |
| `IMAGE_TOO_LARGE`       | `image_too_large`                              | `502` |

## Image Generation Migration (`POST /v1/images/generations`)

- **`model`**: optional, defaults to `"antigravity"` (or pass `AGY_IMAGE_MODEL` / pinned model).
- **`n`**: only `1` (or omitted).
- **`response_format`**: only `"b64_json"` (or omitted); `"url"` returns `400 unsupported_parameter`.
- **`size`** mapping:
  - `auto`, `256x256`, `512x512`, `1024x1024` (or omitted) → `1:1`
  - `1024x768`, `1280x960` → `4:3`
  - `1280x720`, `1536x1024`, `1792x1024` → `16:9`
  - Portrait/other sizes → `400 invalid_size`
- **Body limit**: remains **16 KB**.
- **Decoding response**: decode `res.data[0].b64_json` from base64 (PNG/JPEG/WebP).

```ts
const img = await openai.images.generate({
  model: "antigravity",
  prompt: "Minimalist watercolor lighthouse at dawn",
  size: "1024x1024",
  response_format: "b64_json",
});
const bytes = Buffer.from(img.data[0].b64_json!, "base64");
```

## Chat Completions Notes (`POST /v1/chat/completions`)

- **Dropped features on the Tunnel API**: `generateTitle` and `generateFollowUps` are no longer exposed over `/v1/*` (they remain internal for `/admin/playground/stream`). Remove those flags from client payloads and generate titles/follow-ups client-side if needed.
- **Session continuation**: read `X-Session-Id` from the response headers immediately (sent before streaming chunks begin) and send `X-Session-Id: <uuid>` on subsequent turns. When `X-Session-Id` is sent, only the latest user message in `messages` is forwarded.
- **Reconnect / detached turn recovery**:
  1. Poll `GET /v1/conversations/:id` until `metadata.in_progress !== "true"`.
  2. Read `GET /v1/conversations/:id/items` and take the latest `role === "assistant"` item (`content[0].text`).
- **Sampling params**: `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, and `stop` are accepted and ignored because headless `agy -p` / `claude -p` do not expose sampling flags.
- **Sandbox rejections**: `tools`/`functions`, `n !== 1`, `role: "tool" | "function"`, multimodal `image_url` parts, and `system`/`developer` messages (when profile forbids `allowSystemContext`) fail closed with `400`.
- **Same auth & actor headers**: continue forwarding `CF-Access-Client-Id`/`CF-Access-Client-Secret` (or local `Bearer`), `X-Request-Id`, `X-Source-Feature`, `X-End-User-Id`, and `X-End-User-Ip`.

## `@one-connector/client` SDK Changes

If your app consumes `@one-connector/client`:

- `client.listSessions()` → `client.listConversations()`
- `client.getSession(id)` → `client.getConversation(id)` + `client.listConversationItems(id)`
- `client.deleteSession(id)` → `client.deleteConversation(id)`
- `client.createConversation()` is newly available.
- `client.streamChat(...)` now hits `POST /v1/chat/completions` (`model`, `includeUsage`, `onSessionId`, `onDelta`, `onDone`, `onRecovered`). `provider`, `generateTitle`, `generateFollowUps`, and `onMeta` were removed.
- `OneConnectorError.isSessionNotFound` → `OneConnectorError.isNotFound`.
- `createOneConnectorProxyHandler` now proxies `/chat/completions` (and `/`), `/models`, `/models/:model`, `/images/generations`, `/audio/speech`, `/conversations`, `/conversations/:id`, and `/conversations/:id/items` (and forwards `X-Session-Id` both ways).

## Client App Migration Checklist

- [ ] Replace `POST /v1/chat/stream` with `POST /v1/chat/completions` (or official `openai` SDK / updated `@one-connector/client`).
- [ ] Persist `X-Session-Id` response header and send it on follow-up turns.
- [ ] Remove `generateTitle` / `generateFollowUps` from Tunnel API requests (or handle client-side).
- [ ] Replace `POST /v1/images/generate` with `POST /v1/images/generations` and decode `data[0].b64_json`.
- [ ] Replace `/v1/sessions*` calls with `/v1/conversations*` and `/v1/conversations/:id/items`.
- [ ] Update error handling to read `err.error.code` / `err.error.message` / `err.error.type`.
- [ ] Verify `POST /v1/audio/speech` callers continue working unchanged.
