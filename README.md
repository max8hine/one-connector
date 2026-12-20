# OneConnector

A connector layer that exposes local AI agent CLIs behind **Cloudflare Tunnel** as protected Zero-Trust endpoints for authorized apps.

Built with **TypeScript**, **Hono**, **Zod**, **Node `node:sqlite`**, and **Vite+ (`vp`)**.

![OneConnector Monitoring Dashboard](./public/demo.png)

## Table of Contents

- [Supported Agents](#supported-agents)
- [Antigravity Terms of Service Alignment](#antigravity-terms-of-service-alignment)
- [Why OneConnector?](#why-oneconnector)
- [Architecture](#architecture)
- [Security Measures](#security-measures)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Integration Guide](#integration-guide)
- [Running Locally](#running-locally)
- [HTTP / SSE Wire Contract](#http--sse-wire-contract)
- [TypeScript SDK & OpenAI Examples](#typescript-sdk--openai-examples)
- [Global Profile & Per-Source Policies](#global-profile--per-source-policies)
- [Cloudflare Tunnel & Zero Trust Setup](#cloudflare-tunnel--zero-trust-setup)
- [License](#license)

## Supported Agents

| Agent                       | Provider ID   | Status             | Notes                                                                                             |
| --------------------------- | ------------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| **Antigravity CLI (`agy`)** | `antigravity` | ✅ Supported       | Unmodified `agy -p` NDJSON streaming, `--sandbox`, `--settings`, session resume                   |
| **Claude Code (`claude`)**  | `claude-code` | ✅ Supported       | Unmodified `claude -p` NDJSON streaming (`ENABLE_CLAUDE_PROVIDER=true`), `--tools ""`, `--resume` |
| **Mock Driver (dev/test)**  | `mock`        | ✅ Supported (dev) | Deterministic offline streaming (`ENABLE_MOCK_PROVIDER=true`)                                     |

### Antigravity Terms of Service Alignment

`packages/provider-antigravity` is built to stay inside the permitted headless CLI category of the [Google Antigravity Terms of Service](https://antigravity.google/terms) (Clause 6):

- **Unmodified Official CLI (`agy -p`):** `OneConnector` spawns the host's unmodified `agy` binary directly via `agy -p ... --output-format stream-json --sandbox --disable-slash-commands --settings ...` and never alters or bypasses the Antigravity runtime.
- **No Credential Extraction or External Token Reuse:** Subprocesses receive only an allowlisted environment (`buildCleanChildEnv`) and rely on the host's `agy login` session inside `agy`. `OneConnector` never reads, caches, or forwards OAuth tokens (`~/.gemini`) to make direct backend requests outside `agy`.
- **Operator Usage Boundaries:** Under Clause 6, calling `agy -p` from your own workflows or third-party agent tools is permitted, whereas **extracting OAuth tokens**, **repurposing an individual entitlement as a raw model proxy for external agent loops**, or **sharing, pooling, or reselling individual user entitlements across multiple external users** remains prohibited. Ensure deployed tunnel callers operate within the entitlement scope of your Antigravity plan.

## Why OneConnector?

Running an AI CLI on your own machine behind Cloudflare Tunnel lets edge Workers or static sites stream responses without managing GPU servers or third-party proxy fees—but exposing a local CLI directly is risky. `OneConnector` adds the thin safety and observability layer in between:

- **Dual-Port Isolation (Loopback Only):**
  - `127.0.0.1:4310` (**Tunnel API**) — mapped to Cloudflare Tunnel (OpenAI-compatible `/v1/models`, `/v1/models/:model`, `/v1/chat/completions`, `/v1/images/generations`, `/v1/audio/speech`, `/v1/conversations*`, plus passive `/health`).
  - `127.0.0.1:4311` (**Admin API**) — local-only (`/admin/summary`, `/admin/timeseries`, `/admin/config`, `/admin/alerts/*`, `/admin/logs`, `/admin/sessions`, `/admin/jobs`, `/admin/events`, `/admin/playground/stream`), never exposed through the tunnel.
- **Fail-Closed Zero Trust Auth:** Verifies `Cf-Access-Jwt-Assertion` signatures via Cloudflare Access JWKS (`jose`) and maps Service Token `common_name` values to caller labels (`SOURCE_MAP`)—never falling back to local Bearer keys when an Access header is present.
- **Profile Isolation & Subprocess Sandboxing:**
  - A single global profile in `profiles/` (`AGENTS.md` + locked-down `agy-settings.json`) is enforced by default, with optional server-side per-source overrides via `SOURCE_PROFILE_MAP` (never client-selectable).
  - Child processes receive only an allowlisted environment (`PATH`, `HOME`, explicit overrides)—host secrets never bleed into CLI subprocesses.
  - Untrusted user prompts are fenced in `<user_input>...</user_input>` with literal delimiter tags escaped.
- **Pluggable Provider Seam & OpenAI Wire Protocol:** `ProviderDriver` / `ProviderInstance` separation in `@one-connector/provider-core` supports `antigravity`, `claude-code`, `tts`, and dev `mock` drivers behind a uniform OpenAI-compatible `/v1/*` surface (see [docs/openai-migration.md](./docs/openai-migration.md) if upgrading from earlier native routes).
- **Observability, Dashboard & Out-of-Band Alerts:** Concurrency semaphore (`429 BUSY`), early-stop `AbortController` cancellation with POSIX process-group cleanup (`SIGINT` → `SIGKILL`), 15s SSE keepalive heartbeats, `node:sqlite` WAL logs + time-series metrics, live transcript viewer, and optional Discord/Slack/Telegram/JSON webhook alerts (`ALERT_WEBHOOK_URL`).

## Architecture

### Package Dependency Graph

```text
packages/contracts             Zod wire & admin schemas (browser-safe, includes OpenAI, timeseries, config, alerts)
        ▲
packages/provider-core         ProviderDriver/Instance, Registry, env allowlist, prompt fence, subprocess helpers, mock driver
        ▲
packages/provider-antigravity  Antigravity (`agy`) CLI driver, NDJSON stream parser, cache cleanup, doctor script
packages/provider-claude-code  Claude Code (`claude`) CLI driver, NDJSON stream parser, locked tool flags, doctor script
        ▲
packages/client                Zero-dependency TypeScript SDK (`OneConnectorClient`, SSE parser, reconnect polling, Worker proxy)
        ▲
apps/connector                 Dual-port Hono server (:4310 Tunnel API, :4311 Admin API), OpenAI adapter, AlertService, SourcePolicy, SQLite WAL
        ▲
apps/web                       Vite + React live monitoring dashboard (transcript drawer, time-series charts, config & alerts panel)
```

### Turn Lifecycle & Reconnect Sync

Accepted turns run decoupled from the client HTTP/SSE socket so transient mobile or tunnel drops never lose an answer, and optional per-user capping (`MAX_SESSIONS_PER_USER`, default `0` = unlimited) or TTL expiry (`SESSION_TTL_DAYS`) cleans both SQLite rows and `agy`'s on-disk conversation cache:

```mermaid
sequenceDiagram
    participant Client as Client App
    participant API as Tunnel API (:4310)
    participant JM as JobManager (Live State)
    participant Runner as Detached Turn Runner
    participant DB as SQLite (connector.db)
    participant Agy as agy CLI

    Client->>API: POST /v1/chat/completions (messages, stream: true, X-Session-Id?)
    API->>DB: resolveOrCreateSession (stores actor_key)
    API->>DB: evictExcessUserSessions (if MAX_SESSIONS_PER_USER > 0, skip active)
    API-->>Agy: (async, ID-scoped) agy conversations clean --yes <evicted_ids>
    API->>DB: insertSessionTurn (status = 'running', assistant_response = NULL)
    API->>JM: tryAcquire (AbortController + liveTurn buffer)
    API->>Runner: start detached turn (DetachedSseRelay)
    API-->>Client: HTTP 200 (X-Session-Id header) + SSE role chunk

    loop Streaming deltas
        Agy-->>Runner: text delta
        Runner->>JM: appendLiveResponse(delta)
        Runner-->>Client: SSE chat.completion.chunk (if still connected)
    end

    Note over Client,API: Connection drops / app backgrounded
    API-->>Runner: detach SSE relay & close stream (do NOT kill agy)
    Agy-->>Runner: remaining deltas + done
    Runner->>DB: updateSessionTurn (full assistantResponse, status = 'success')
    Runner->>DB: insertRequestLog (status = 'success')
    Runner->>JM: jobHandle.finish('completed')  [after DB commit]

    Note over Client,API: Client reconnects later
    Client->>API: GET /v1/conversations/:id & GET /v1/conversations/:id/items
    API->>DB: getSessionDetail (sessions + session_turns)
    API->>JM: attachLiveTurnState (metadata.in_progress + live partial text if running)
    API-->>Client: { metadata: { in_progress: "false" }, items: [..., { status: "completed" }] }
```

Key lifecycle invariants:

- **Commit-before-release:** SQLite `session_turns` and `request_logs` are committed before `JobManager` releases the active job slot, so polling `GET /v1/conversations/:id` never hits a gap between `metadata.in_progress === "true"` and the saved answer.
- **Startup crash recovery:** On boot, `reconcileInterruptedTurns()` flips any leftover `status = 'running'` turns from a crashed/restarted connector process to `aborted`.
- **Bounded detachment & explicit cancel:** Background turns remain bounded by `MAX_CONCURRENT_JOBS`, one active turn per session (`409 session_busy`), `DEFAULT_TURN_TIMEOUT_MS`, `MAX_OUTPUT_CHARS`, `POST /admin/jobs/:id/cancel`, `DELETE /v1/conversations/:id`, and `SecurityGuard.tripCutoff()`.
- **ID-scoped cache cleanup:** Eviction, TTL pruning, and `DELETE /v1/conversations/:id` call `agy conversations clean --yes <id...>` only with validated `provider_conversation_id`s owned by `OneConnector`, leaving unrelated local `agy` conversations untouched.

## Security Measures

Because `OneConnector` bridges internet-facing apps to local AI CLIs on your host machine, every layer is designed fail-closed:

| Layer                           | Measure                                                                                  | How It Protects the Host                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Network Isolation**           | Dual-port loopback binding (`127.0.0.1` only)                                            | Port `4310` (Tunnel API) is the only port exposed via Cloudflare Tunnel; port `4311` (Admin Dashboard & Playground) is unreachable from the internet.                                                                                                                                                                                                                                   |
| **Zero-Trust Auth**             | Fail-closed Cloudflare Access JWT (`jose` JWKS) + constant-time Bearer                   | When `Cf-Access-Jwt-Assertion` is present, signature, issuer, audience (`CF_ACCESS_AUD`), and `common_name` (`SOURCE_MAP`) must verify—never falling back to `LOCAL_API_KEY`. Stored tokens/client IDs are SHA-256 hashed.                                                                                                                                                              |
| **Subprocess Isolation**        | Allowlisted child `env` + optional `AGY_HOME`/`CLAUDE_HOME` + locked CLI flags           | Spawns CLIs with only `PATH`, `HOME` (or isolated `AGY_HOME`/`CLAUDE_HOME` so personal skills/MCPs never load), and explicit overrides—never leaking `process.env` secrets. `agy` runs with `--sandbox`, `--disable-slash-commands`, and deny-all `agy-settings.json`; `claude` runs with `--tools ""`, `--strict-mcp-config`, `--setting-sources ""`, and `--permission-mode dontAsk`. |
| **Session Scoping**             | Server-enforced profile + `(source_id, actor_key, provider)` lock                        | Rejects cross-source, cross-actor, or cross-provider `sessionId` resume attempts with `403` and logs hijack attempts.                                                                                                                                                                                                                                                                   |
| **Prompt & Payload Guard**      | `16 KB` body limit + `4,000`-char prompt cap + pattern inspection + `<user_input>` fence | Rejects injection/exfiltration patterns (`<\/user_input>`, instruction overrides, `.env`/`~/.ssh` probing, shell RCE payloads) with `403 UNSAFE_PROMPT` (`unsafe_prompt` on OpenAI route), escapes literal tags, and caps output chars per turn (`MAX_OUTPUT_CHARS`).                                                                                                                   |
| **Rate Limiting & Concurrency** | Per-actor sliding window + optional `SOURCE_RATE_LIMIT_MAP` + concurrency semaphore      | Limits each `X-End-User-Id` or HMAC-hashed `X-End-User-Ip` (`USER_RATE_LIMIT_MAX=20`/hr, raw IPs never stored), supports per-source overrides, and caps concurrent CLI runs (`MAX_CONCURRENT_JOBS=2` → `429 BUSY`).                                                                                                                                                                     |
| **Latched Self-Cutoff**         | Automatic circuit breaker persisted in SQLite                                            | Trips on unsafe prompts, repeated auth failures, session hijack attempts, rate-limit floods, global velocity spikes, or consecutive provider errors—cancelling active tunnel jobs and blocking tunnel traffic (`503 CUTOFF`) until manually resumed on `127.0.0.1:4311`.                                                                                                                |
| **Out-of-Band Alerts**          | Cooldown-deduplicated webhook notifications (`ALERT_WEBHOOK_URL`)                        | Sends immediate alerts to Discord, Slack, Telegram, or generic JSON endpoints on cutoff trips/resumes, auth-failure bursts, and provider outages—with a **Send Test Alert** button in the Config panel.                                                                                                                                                                                 |
| **Model Pinning**               | `AGY_*` / `CLAUDE_*` allowlists + `SOURCE_MODEL_MAP` / `SOURCE_CLAUDE_MODEL_MAP`         | External callers cannot override the model or effort; unpinned models on `/v1/chat/completions` fail closed with `404 model_not_found`, and allowlist/effort conflicts are validated at startup.                                                                                                                                                                                        |

## Requirements

- **Node.js** `>= 22.18` (uses built-in `node:sqlite` and native TypeScript execution)
- **pnpm** + **Vite+ (`vp`)**
- **Cloudflare CLI (`cf`)** (`v1.1.0+`) for Tunnel & Zero Trust Access provisioning (`cf tunnels run` bundles managed `cloudflared`)
- **Antigravity CLI (`agy`)** logged in (`agy login`, or `pnpm agy:login` when using isolated `AGY_HOME=./data/agy-home`)
- _(Optional)_ **Claude Code CLI (`claude`)** logged in (`claude login`, set `ENABLE_CLAUDE_PROVIDER=true` in `.env`)

## Quick Start

```bash
git clone https://github.com/max8hine/one-connector.git
cd one-connector
cp .env.example .env
pnpm install
```

Set a random `LOCAL_API_KEY` in `.env`:

```bash
openssl rand -hex 32
```

(Optional, recommended) Isolate `agy` from your personal `~/.agents/skills`, `~/.gemini/AGENTS.md`, and MCPs by setting `AGY_HOME=./data/agy-home` in `.env` and signing in once inside that folder:

```bash
pnpm agy:login
```

Verify your workspace and local `agy` setup:

```bash
vp check
vp test run
pnpm doctor:antigravity   # runs a live isolated turn against profiles/
pnpm doctor:claude        # optional: verify Claude Code CLI when ENABLE_CLAUDE_PROVIDER=true
```

## Integration Guide

> **Audience:** AI coding agents and engineers wiring a client application to `OneConnector`. Choose either the **native streaming API** (or zero-dep `@one-connector/client` SDK) or the **OpenAI-compatible endpoint** (`POST /v1/chat/completions`). Refer to [HTTP / SSE Wire Contract](#http--sse-wire-contract) and [TypeScript SDK & OpenAI Examples](#typescript-sdk--openai-examples) for full payloads.

### 1. Architecture & Security Boundary

- **Proxy through your backend only:** Route all `OneConnector` calls through a server or edge Worker (e.g. `POST /api/ai`, `GET /api/ai/sessions`, `GET /api/ai/sessions/:sessionId`, `DELETE /api/ai/sessions/:sessionId`). Keep all credentials server-side; browser code must only talk to your app's own endpoints.
- **Server-enforced profile & model pinning:** `OneConnector` enforces `profiles/` (or an explicit server-side `SOURCE_PROFILE_MAP` entry) and pinned models server-side. Omit `profileId`, arbitrary model overrides, and `systemContext` / `system` messages (rejected with `400`).

### 2. Environment & Authentication

Configure these server-side environment variables / secrets in the client app:

| Environment                                 | Base URL (`ONECONNECTOR_URL`)   | Required Auth Headers                                                                                                                                                        |
| ------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local dev**                               | `http://127.0.0.1:4310`         | `Authorization: Bearer <LOCAL_API_KEY>`                                                                                                                                      |
| **Production (Cloudflare Tunnel + Access)** | `https://<your-connector-host>` | `CF-Access-Client-Id: <CLIENT_ID>`, `CF-Access-Client-Secret: <CLIENT_SECRET>` (plus `Authorization: Bearer <TUNNEL_API_KEY>` if `TUNNEL_API_KEY` is configured on the host) |

### 3. Request Headers

Send these headers on every call (`POST`, `GET`, and `DELETE`):

| Header             | Required    | Purpose                                                                                                                                  |
| ------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `Content-Type`     | On `POST`   | `application/json`                                                                                                                       |
| `X-Request-Id`     | Recommended | Per-request UUID (≤ 128 chars) for end-to-end log tracing                                                                                |
| `X-Source-Feature` | Recommended | Short feature tag (≤ 64 chars, e.g. `chat-widget`) recorded in logs                                                                      |
| `X-End-User-Id`    | Recommended | Authenticated end-user ID for per-user rate limits (`20`/hr) and optional session cap (`MAX_SESSIONS_PER_USER`, default `0` = unlimited) |
| `X-End-User-Ip`    | Recommended | Visitor IP (e.g. from `CF-Connecting-IP`); HMAC-SHA256 hashed server-side, never stored raw                                              |

**Scope invariant:** Sessions are bound to `(source_id, actor_key, provider)`. Forward the **same** auth and actor headers (`X-End-User-Id` / `X-End-User-Ip`) across `POST`, `GET`, and `DELETE` for a given user, or `OneConnector` returns `403`.

### 4. Endpoints & Streaming Contract

All `/v1/*` endpoints are OpenAI-compatible and return `{ error: { message, type, param, code } }` on failure. See [docs/openai-migration.md](./docs/openai-migration.md) if migrating from the removed legacy routes.

1. **Models — `GET /v1/models` & `GET /v1/models/:model`**
   - Lists registered provider IDs, effective pinned models (including `AGY_IMAGE_MODEL` when set), and `gemini-3.8-flash-lite-tts` when TTS is enabled.
2. **Chat Completions — `POST /v1/chat/completions`**
   - Supports `stream: true` (`chat.completion.chunk` SSE ending in `data: [DONE]`, optional `stream_options.include_usage`) and non-streaming JSON.
   - Persist the returned `X-Session-Id` header immediately and send it on follow-up turns for stateful multi-turn sessions (when omitted, prior messages in `messages` are flattened).
3. **Images Generations — `POST /v1/images/generations`**
   - Body: `{ "model"?: "antigravity", "prompt": "...", "size"?: "1024x1024", "n"?: 1, "response_format"?: "b64_json" }` (16 KB body limit).
   - Returns `{ created, data: [{ b64_json }] }`. Supported sizes: `auto`/`256x256`/`512x512`/`1024x1024` (`1:1`), `1024x768`/`1280x960` (`4:3`), `1280x720`/`1536x1024`/`1792x1024` (`16:9`).
4. **Audio Speech — `POST /v1/audio/speech`**
   - OpenAI-compatible speech synthesis powered by Gemini 3.8 Flash-Lite TTS.
5. **Conversations — `POST /v1/conversations`, `GET /v1/conversations`, `GET /v1/conversations/:id`, `GET /v1/conversations/:id/items`, `DELETE /v1/conversations/:id`**
   - Actor-scoped conversation management and detached turn recovery (`metadata.in_progress === "true"` while running; latest assistant item status `"in_progress" | "completed" | "incomplete"`). `GET /v1/conversations` is a connector list extension matching OpenAI's `{ object: "list", data, first_id, last_id, has_more }` envelope.
6. **Health check — `GET /health`**
   - Passive readiness check (no auth required, never spawns a CLI turn).

### 5. Reconnect & Error Handling Matrix

| Condition / HTTP Status                    | `error.code`                                             | Required Client Behavior                                                                                                                                                                                              |
| ------------------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSE disconnect, app backgrounded, or `409` | `session_busy`                                           | Poll `GET /v1/conversations/:id` and `GET /v1/conversations/:id/items` every `1.5–2s` until `metadata.in_progress !== "true"`. Render the latest assistant item (`content[0].text`) while `status === "in_progress"`. |
| `404`                                      | `session_not_found` / `conversation_not_found`           | Clear the stored `X-Session-Id` and start a fresh turn (conversation was evicted by the per-user cap or deleted).                                                                                                     |
| `429`                                      | `busy` / `rate_limit_exceeded`                           | Show retryable busy/rate-limit feedback; respect the `Retry-After` response header when present.                                                                                                                      |
| `503`                                      | `cutoff`                                                 | Show temporary service pause; do not tight-loop retry.                                                                                                                                                                |
| `403`                                      | `unsafe_prompt`                                          | Reject the prompt in UI; do not auto-retry.                                                                                                                                                                           |
| `401` / `403`                              | `invalid_api_key` / `forbidden` / `*_mismatch`           | Verify Access/Bearer credentials and ensure `X-End-User-Id` / `X-End-User-Ip` match the conversation owner.                                                                                                           |
| `400` / `413`                              | `invalid_request` / `invalid_size` / `request_too_large` | Enforce prompt limits (`4,000` chars default) and body limits client-side (`16 KB` for images/speech).                                                                                                                |

### 6. Implementation Checklist

An integration is complete when all of the following are verified:

- [ ] Server/Worker proxy routes forward `/v1/chat/completions`, `/v1/images/generations`, `/v1/audio/speech`, `/v1/models`, and `/v1/conversations*` with zero credentials in browser bundles—or use `@one-connector/client` / the official `openai` SDK.
- [ ] Auth headers switch cleanly between local Bearer (`http://127.0.0.1:4310`) and production Cloudflare Access Service Token headers via env vars.
- [ ] `X-Request-Id`, `X-Source-Feature`, and consistent `X-End-User-Id` / `X-End-User-Ip` headers are forwarded on every request.
- [ ] SSE parser handles OpenAI `chat.completion.chunk` frames and `[DONE]`, ignores `:` keepalives, and persists `X-Session-Id` immediately.
- [ ] Dropped streams and `409 session_busy` fall back to polling `GET /v1/conversations/:id` + `/items` until `metadata.in_progress !== "true"`.
- [ ] Deleting a chat calls `DELETE /v1/conversations/:id` (treating `404` as success), and `404` clears stale `X-Session-Id` state.

## Running Locally

```bash
# Start dual-port server (127.0.0.1:4310 Tunnel API & 127.0.0.1:4311 Admin Dashboard)
pnpm start                # or `pnpm dev` for watch mode (`pnpm dev:web` for Vite HMR)

# Start connector + live dashboard (http://127.0.0.1:4311) + Cloudflare Tunnel together
pnpm start tunnel         # or `pnpm start:tunnel` (pass `--no-open` to skip opening browser)

# Gracefully stop both connector and tunnel processes
pnpm stop
```

### Smoke Test (Local Dev)

With `ENABLE_MOCK_PROVIDER=true` in `.env` (or using `"provider":"antigravity"`):

```bash
curl http://127.0.0.1:4310/health

curl -N -X POST http://127.0.0.1:4310/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <YOUR_LOCAL_API_KEY>" \
  -d '{"model":"mock","messages":[{"role":"user","content":"Hello!"}],"stream":true}'
```

## OpenAI-Compatible Wire Contract (`/v1/*`)

> Upgrading from earlier native routes (`/v1/chat/stream`, `/v1/images/generate`, `/v1/sessions*`)? See [docs/openai-migration.md](./docs/openai-migration.md).

### `GET /v1/models`, `GET /v1/models/:model` & `POST /v1/chat/completions`

OpenAI Chat Completions & Models compatibility routed through `SecurityGuard`, fail-closed auth, model pinning, concurrency semaphore, detached execution, and SQLite logging:

- `GET /v1/models` lists registered chat provider IDs (`antigravity`, `claude-code`, `mock`), the caller's effective pinned model, `AGY_IMAGE_MODEL` (when set), and `gemini-3.8-flash-lite-tts` when the TTS provider is enabled.
- `GET /v1/models/:model` returns the matching model object or `404 model_not_found`.
- `POST /v1/chat/completions` supports both streaming (`stream: true`, `chat.completion.chunk` SSE ending in `data: [DONE]`, optional `stream_options.include_usage`) and non-streaming JSON responses.
- Model pinning is fail-closed: only registered chat provider IDs, the caller's pinned model (`SOURCE_MODEL_MAP` / `AGY_DEFAULT_MODEL` / `SOURCE_CLAUDE_MODEL_MAP` / `CLAUDE_DEFAULT_MODEL`), or `default`/`auto` are accepted; unpinned models (including `gemini-3.8-flash-lite-tts`) return `404 model_not_found`.
- Custom `system`/`developer` messages, `tools`/`functions`, `n > 1`, and multimodal `image_url` parts are rejected while global profile locking is active. Sampling parameters (`temperature`, `top_p`, `stop`, `max_tokens`, `max_completion_tokens`) are accepted and ignored by headless CLIs.
- Pass `X-Session-Id: <uuid>` for stateful multi-turn sessions (returned on every completion response).

### `POST /v1/images/generations`

OpenAI Images Generations endpoint backed by Antigravity image generation (16 KB body limit):

- Request JSON: `{ "model"?: "antigravity", "prompt": "...", "size"?: "1024x1024", "n"?: 1, "response_format"?: "b64_json" }`
- `size` mapping: `auto`/`256x256`/`512x512`/`1024x1024` (or omitted) → `1:1`; `1024x768`/`1280x960` → `4:3`; `1280x720`/`1536x1024`/`1792x1024` → `16:9`. Unsupported sizes return `400 invalid_size`.
- Only `n=1` and `response_format="b64_json"` are supported.
- Response JSON: `{ "created": 1734700000, "data": [{ "b64_json": "..." }] }`.

### `POST /v1/audio/speech` (Gemini 3.8 Flash-Lite TTS)

Single-speaker, stateless OpenAI-compatible speech synthesis powered directly by Google's **Gemini 3.8 Flash-Lite TTS** via the `@google/genai` Interactions API (`store: false`). It runs behind the same Cloudflare Access / API key auth, `SecurityGuard` rate limits, prompt inspection, emergency cutoff, and SQLite `request_logs` observability as chat traffic, while using its own dedicated concurrency pool (`TTS_MAX_CONCURRENT_JOBS`, default `4`).

- **Hardcoded server parameters** (client-supplied `model`, `response_format`, `stream_format`, `stream`, and `speed` are silently ignored so OpenAI SDK payloads work seamlessly):
  - `model`: `"gemini-3.8-flash-lite-tts"`
  - `response_format`: `"wav"` (requests clean `audio/l16` 24 kHz 16-bit mono LE PCM upstream and prepends a single 44-byte streaming WAV header downstream to avoid Gemini's embedded C2PA chunk)
  - `stream_format`: `"audio"` (chunked binary WAV stream with `Cache-Control: no-store`)
- **Request JSON body**:
  - `input` (string, required): Text to synthesize (max `TTS_MAX_INPUT_CHARS`, default `4096`, hard max `8192`). Inline vocal tags such as `<laugh>`, `<sigh>`, `<cough>`, `<breath>`, `<short pause>`, and `|mhm|` are passed through verbatim.
  - `voice` (string, optional, default `TTS_DEFAULT_VOICE` = `"Enceladus"`): Case-insensitive match against the 30 prebuilt Gemini TTS voices below or any alias defined in `TTS_VOICE_ALIAS_MAP`. Unknown voices return `400 invalid_voice`.
  - `emotion` (string, optional, max `100` chars): Short emotion tag mapped into Gemini `speech_metadata.style`.
  - `instructions` (string, optional, max `500` chars): Delivery/style guidance combined with `emotion` into `speech_metadata.style`.
- **Auto-enablement & `/health`**:
  - Setting `GEMINI_API_KEY` automatically registers the `tts` provider (`status: "ready"`) unless `ENABLE_TTS_PROVIDER=false`.
  - Setting `ENABLE_TTS_PROVIDER=true` without `GEMINI_API_KEY` registers `tts` with `status: "unavailable"` (`/health` reports `"degraded"`).
  - When neither is set, `tts` is not registered (`/health` remains `"ok"`), and `POST /v1/audio/speech` returns `503 tts_unavailable`.
- **Pre-header error handling**: The connector awaits the first event from Gemini before sending `200 OK`, so immediate upstream failures (`429`, `502`, `503`, `504`) return proper OpenAI-formatted JSON errors instead of a truncated audio stream.

**Available Gemini TTS Voices (30):**

|             |                 |                |             |              |               |
| ----------- | --------------- | -------------- | ----------- | ------------ | ------------- |
| `Zephyr`    | `Puck`          | `Charon`       | `Kore`      | `Fenrir`     | `Leda`        |
| `Orus`      | `Aoede`         | `Callirrhoe`   | `Autonoe`   | `Enceladus`  | `Iapetus`     |
| `Umbriel`   | `Algieba`       | `Despina`      | `Erinome`   | `Algenib`    | `Rasalgethi`  |
| `Laomedeia` | `Achernar`      | `Alnilam`      | `Schedar`   | `Gacrux`     | `Pulcherrima` |
| `Achird`    | `Zubenelgenubi` | `Vindemiatrix` | `Sadachbia` | `Sadaltager` | `Sulafat`     |

### `POST /v1/conversations`, `GET /v1/conversations`, `GET /v1/conversations/:id`, `GET /v1/conversations/:id/items`, & `DELETE /v1/conversations/:id`

Actor-scoped OpenAI Conversations API surface backed by SQLite (`sessions` + `session_turns`) and strictly scoped to `(source_id, actor_key)`:

- `POST /v1/conversations` creates an empty conversation and returns `{ id, object: "conversation", created_at, metadata }`.
- `GET /v1/conversations?limit=20&offset=0` lists actor-scoped conversations in an OpenAI `{ object: "list", data, first_id, last_id, has_more }` envelope (connector extension for Recent Chats sidebars).
- `GET /v1/conversations/:id` returns the conversation object with `provider`, `title`, `in_progress`, `request_count`, `total_input_tokens`, `total_output_tokens`, and `updated_at` in `metadata`.
- `GET /v1/conversations/:id/items?order=asc|desc&limit=100` returns ordered `conversation.item` message entries (`input_text` / `output_text`, `status: "in_progress" | "completed" | "incomplete"`).
- `DELETE /v1/conversations/:id` deletes SQLite history, cancels any running turn, cleans the provider cache, and returns `{ id, object: "conversation.deleted", deleted: true }`.

### `GET /health`

Strictly passive—never spawns a CLI turn or interactive login. Returns uptime, active job counts, and cached provider status snapshots.

### Admin Endpoints (`127.0.0.1:4311` only)

- `GET /` (React Monitoring Dashboard — live sessions, transcript drawer, time-series charts, effective config & webhook alerts, logs, active jobs, and local playground)
- `GET /admin/status`
- `GET /admin/summary?window=24h|7d&source=...&hideLocal=true|false`
- `GET /admin/timeseries?window=24h|7d&source=...&hideLocal=true|false`
- `GET /admin/config` (redacted read-only effective config & per-source policy snapshot)
- `GET /admin/alerts/status` & `POST /admin/alerts/test` (out-of-band webhook alerts for Discord, Slack, Telegram, or generic JSON)
- `GET /admin/sessions?source=...&hideLocal=true|false&limit=50&offset=0`
- `GET /admin/sessions/:sessionId` & `DELETE /admin/sessions/:sessionId`
- `GET /admin/logs?source=...&status=...&sessionId=...&hideLocal=true|false&limit=50&offset=0`
- `GET /admin/jobs` & `POST /admin/jobs/:id/cancel`
- `GET /admin/security`, `POST /admin/security/cutoff`, & `POST /admin/security/resume`
- `POST /admin/providers/:id/probe`
- `GET /admin/events` (SSE live job, log, & security updates)
- `POST /admin/playground/stream`

## TypeScript SDK & OpenAI Examples

### Option A: Zero-Dependency `@one-connector/client` SDK

Install directly from this public GitHub repo (bundled with TypeScript `.d.ts` types—no `-D` or separate `@types` package needed):

```bash
# pnpm (pinned to a release tag)
pnpm add "github:max8hine/one-connector#v0.1.0&path:packages/client"

# or universal GitHub Release tarball (works with pnpm, npm, and bun)
pnpm add https://github.com/max8hine/one-connector/releases/download/v0.1.0/one-connector-client-0.1.0.tgz
```

Use `@one-connector/client` to skip hand-rolling SSE parsing, reconnect-to-poll fallback, and Worker proxying:

```ts
import { OneConnectorClient, createOneConnectorProxyHandler } from "@one-connector/client";

const client = new OneConnectorClient({
  baseUrl: process.env.ONECONNECTOR_URL!, // e.g. "https://connector.example.com"
  cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID,
  cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
  bearerToken: process.env.ONECONNECTOR_API_KEY,
  sourceFeature: "chat-widget",
});

// Streams OpenAI chat.completion.chunk SSE and falls back to polling /v1/conversations/:id on drops
const result = await client.streamChat({
  userPrompt: "Summarize our roadmap",
  sessionId: existingSessionId,
  includeUsage: true,
  endUserId: user.id,
  endUserIp: clientIp,
  onSessionId: (sid) => saveSessionId(sid),
  onDelta: (text) => writeToClient(text),
});

// List actor-scoped chat history directly from OneConnector
const { data: conversations } = await client.listConversations({ endUserId: user.id, limit: 20 });

// Drop-in Cloudflare Worker / Fetch proxy handler (keeps credentials server-side)
export const handleApiRequest = createOneConnectorProxyHandler({
  baseUrl: process.env.ONECONNECTOR_URL!,
  cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID,
  cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
  routePrefix: "/api/ai",
  resolveActor: (req) => ({ endUserId: getUserIdFromCookie(req) }),
});
```

### Option B: Standard OpenAI SDK (`POST /v1/chat/completions`)

```ts
import OpenAI from "openai";

const openai = new OpenAI({
  baseURL: `${process.env.ONECONNECTOR_URL}/v1`,
  apiKey: process.env.ONECONNECTOR_API_KEY ?? "unused-when-cf-access-only",
  defaultHeaders: {
    "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID ?? "",
    "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET ?? "",
    "X-End-User-Id": user.id,
  },
});

const stream = await openai.chat.completions.create({
  model: "antigravity", // or "claude-code", "default", or your pinned model ID
  messages: [{ role: "user", content: "Hello from the OpenAI SDK!" }],
  stream: true,
  stream_options: { include_usage: true },
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}

const model = await openai.models.retrieve("antigravity");

const img = await openai.images.generate({
  model: "antigravity",
  prompt: "Minimalist watercolor lighthouse at dawn",
  size: "1024x1024",
  response_format: "b64_json",
});
const pngBytes = Buffer.from(img.data[0]!.b64_json!, "base64");
```

### Option C: Raw `fetch` SSE Client

Any backend or edge app (Cloudflare Worker, Next.js API route, Hono service, etc.) can also stream directly from `POST /v1/chat/completions` using standard `fetch` + `ReadableStream`:

```ts
export async function streamChatCompletion(params: {
  baseUrl: string; // e.g. "https://connector.example.com" or "http://127.0.0.1:4310"
  model?: string;
  userPrompt: string;
  sessionId?: string;
  endUserId?: string;
  endUserIp?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  bearerToken?: string;
  signal?: AbortSignal;
  onSessionId?: (sessionId: string) => void;
  onDelta: (text: string) => void;
}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Request-Id": crypto.randomUUID(),
    "X-Source-Feature": "chat-widget",
  };

  if (params.cfAccessClientId && params.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = params.cfAccessClientId;
    headers["CF-Access-Client-Secret"] = params.cfAccessClientSecret;
    if (params.bearerToken) headers["Authorization"] = `Bearer ${params.bearerToken}`;
  } else if (params.bearerToken) {
    headers["Authorization"] = `Bearer ${params.bearerToken}`;
  }

  if (params.sessionId) headers["X-Session-Id"] = params.sessionId;
  if (params.endUserId) headers["X-End-User-Id"] = params.endUserId;
  if (params.endUserIp) headers["X-End-User-Ip"] = params.endUserIp;

  const res = await fetch(`${params.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers,
    signal: params.signal,
    body: JSON.stringify({
      model: params.model ?? "antigravity",
      messages: [{ role: "user", content: params.userPrompt }],
      stream: true,
    }),
  });

  if (!res.ok || !res.body) {
    const errText = await res.text();
    throw new Error(`OneConnector error (${res.status}): ${errText}`);
  }

  const returnedSessionId = res.headers.get("X-Session-Id");
  if (returnedSessionId) params.onSessionId?.(returnedSessionId);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      const chunk = JSON.parse(payload) as {
        choices?: Array<{ delta?: { content?: string } }>;
        error?: { code?: string; message?: string };
      };
      if (chunk.error) throw new Error(`${chunk.error.code}: ${chunk.error.message}`);
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) params.onDelta(delta);
    }
  }
}
```

## Global Profile & Per-Source Policies

By default, all client applications share a single enforced global profile under `profiles/`:

```text
profiles/
├── AGENTS.md           # Global persona and strict safety rules
├── agy-settings.json   # Locked-down CLI permissions (deny shell/write)
└── sources/            # Optional server-side per-source personas (mapped via SOURCE_PROFILE_MAP)
    └── my-app/
        └── AGENTS.md
```

Server-side per-source policy maps in `.env` (never client-selectable; profile, model, and prompt-limit maps also accept `source_id:feature` keys matching the `X-Source-Feature` header, falling back `source_id:feature` → `source_id` → global):

- `SOURCE_PROFILE_MAP` — map a `source_id` (or `source_id:feature`) to a subdirectory inside `PROFILES_DIR` (always inherits global `agy-settings.json`).
- `SOURCE_MODEL_MAP` / `SOURCE_CLAUDE_MODEL_MAP` — pin specific `antigravity` or `claude-code` models per `source_id` (or `source_id:feature`, validated against `AGY_ALLOWED_MODELS` / `CLAUDE_ALLOWED_MODELS`).
- `MAX_USER_PROMPT_CHARS` / `SOURCE_MAX_PROMPT_CHARS_MAP` — override the default `4,000`-char `userPrompt` ceiling globally or per `source_id` / `source_id:feature` (hard max `32,000`; chat body limit scales automatically while `/v1/images/generations` and `/v1/audio/speech` remain `16 KB`).
- `SOURCE_RATE_LIMIT_MAP` — override per-actor or source-fallback hourly rate limits per `source_id` (never keyed by `X-Source-Feature`).

For consumer or roleplay traffic, consider raising `UNSAFE_PROMPT_TRIP_THRESHOLD` (e.g. `5`, default `1`) so a single matched prompt still fails with `403 UNSAFE_PROMPT` without tripping the latched global `503 CUTOFF`.

Sessions (`sessionId`) are bound to `(source_id, actor_key, provider_instance_id)` in SQLite—cross-source or cross-user resume/read attempts are rejected with `403`.

## Cloudflare Tunnel & Zero Trust Setup

See [docs/cf-setup.md](./docs/cf-setup.md) for step-by-step `cf` CLI commands (with `--dry-run` previews) to provision a named Tunnel, DNS CNAME, Service Token, and Access policy.

## License

[MIT](./LICENSE)
