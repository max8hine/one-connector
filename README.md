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
- [TypeScript Client Example](#typescript-client-example)
- [Global Profile](#global-profile)
- [Cloudflare Tunnel & Zero Trust Setup](#cloudflare-tunnel--zero-trust-setup)
- [License](#license)

## Supported Agents

| Agent                       | Provider ID   | Status             | Notes                                                                           |
| --------------------------- | ------------- | ------------------ | ------------------------------------------------------------------------------- |
| **Antigravity CLI (`agy`)** | `antigravity` | ✅ Supported       | Unmodified `agy -p` NDJSON streaming, `--sandbox`, `--settings`, session resume |
| **Claude Code (`claude`)**  | `claude-code` | 🚧 Planned         | Driver seam ready in `@one-connector/provider-core`                             |
| **Mock Driver (dev/test)**  | `mock`        | ✅ Supported (dev) | Deterministic offline streaming (`ENABLE_MOCK_PROVIDER=true`)                   |

### Antigravity Terms of Service Alignment

`packages/provider-antigravity` is built to stay inside the permitted headless CLI category of the [Google Antigravity Terms of Service](https://antigravity.google/terms) (Clause 6):

- **Unmodified Official CLI (`agy -p`):** `OneConnector` spawns the host's unmodified `agy` binary directly via `agy -p ... --output-format stream-json --sandbox --disable-slash-commands --settings ...` and never alters or bypasses the Antigravity runtime.
- **No Credential Extraction or External Token Reuse:** Subprocesses receive only an allowlisted environment (`buildCleanChildEnv`) and rely on the host's `agy login` session inside `agy`. `OneConnector` never reads, caches, or forwards OAuth tokens (`~/.gemini`) to make direct backend requests outside `agy`.
- **Operator Usage Boundaries:** Under Clause 6, calling `agy -p` from your own workflows or third-party agent tools is permitted, whereas **extracting OAuth tokens**, **repurposing an individual entitlement as a raw model proxy for external agent loops**, or **sharing, pooling, or reselling individual user entitlements across multiple external users** remains prohibited. Ensure deployed tunnel callers operate within the entitlement scope of your Antigravity plan.

## Why OneConnector?

Running an AI CLI on your own machine behind Cloudflare Tunnel lets edge Workers or static sites stream responses without managing GPU servers or third-party proxy fees—but exposing a local CLI directly is risky. `OneConnector` adds the thin safety and observability layer in between:

- **Dual-Port Isolation (Loopback Only):**
  - `127.0.0.1:4310` (**Tunnel API**) — mapped to Cloudflare Tunnel (`/health`, `/v1/chat/stream`, `/v1/sessions/:sessionId`).
  - `127.0.0.1:4311` (**Admin API**) — local-only (`/admin/summary`, `/admin/logs`, `/admin/sessions`, `/admin/jobs`, `/admin/events`, `/admin/playground/stream`), never exposed through the tunnel.
- **Fail-Closed Zero Trust Auth:** Verifies `Cf-Access-Jwt-Assertion` signatures via Cloudflare Access JWKS (`jose`) and maps Service Token `common_name` values to caller labels (`SOURCE_MAP`)—never falling back to local Bearer keys when an Access header is present.
- **Global Profile & Subprocess Sandboxing:**
  - A single global profile in `profiles/` (`AGENTS.md` + locked-down `agy-settings.json`) is enforced across all client apps—callers cannot override or select another profile.
  - Child processes receive only an allowlisted environment (`PATH`, `HOME`, explicit overrides)—host secrets never bleed into CLI subprocesses.
  - Untrusted user prompts are fenced in `<user_input>...</user_input>` with literal delimiter tags escaped.
- **Pluggable Provider Seam:** `ProviderDriver` / `ProviderInstance` separation in `@one-connector/provider-core` lets new CLI or ACP drivers drop in without touching server routing. Includes a dev-only `mock` driver (`ENABLE_MOCK_PROVIDER=true`).
- **Process Lifecycle & SQLite Observability:** Concurrency semaphore (`429 BUSY`), early-stop `AbortController` cancellation with POSIX process-group cleanup (`SIGINT` → `SIGKILL`), 15s SSE keepalive heartbeats, and `node:sqlite` WAL request logs + scoped session mapping.

## Architecture

### Package Dependency Graph

```text
packages/contracts             Zod wire & admin schemas (browser-safe)
        ▲
packages/provider-core         ProviderDriver/Instance, Registry, env allowlist, prompt fence, process guard, mock driver
        ▲
packages/provider-antigravity  Antigravity (`agy`) CLI driver, NDJSON stream parser, cache cleanup, doctor script
        ▲
apps/connector                 Dual-port Hono server (:4310 Tunnel API, :4311 Admin API), SecurityGuard, fail-closed auth, node:sqlite WAL
        ▲
apps/web                       Vite + React live monitoring dashboard (served on 127.0.0.1:4311 only)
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

    Client->>API: POST /v1/chat/stream (prompt, sessionId?)
    API->>DB: resolveOrCreateSession (stores actor_key)
    API->>DB: evictExcessUserSessions (if MAX_SESSIONS_PER_USER > 0, skip active)
    API-->>Agy: (async, ID-scoped) agy conversations clean --yes <evicted_ids>
    API->>DB: insertSessionTurn (status = 'running', assistant_response = NULL)
    API->>JM: tryAcquire (AbortController + liveTurn buffer)
    API->>Runner: start detached turn (DetachedSseRelay)
    API-->>Client: SSE meta { requestId, sessionId, title? }

    loop Streaming deltas
        Agy-->>Runner: text delta
        Runner->>JM: appendLiveResponse(delta)
        Runner-->>Client: SSE delta (if still connected)
    end

    Note over Client,API: Connection drops / app backgrounded
    API-->>Runner: detach SSE relay & close stream (do NOT kill agy)
    Agy-->>Runner: remaining deltas + done
    Runner->>DB: updateSessionTurn (full assistantResponse, status = 'success')
    Runner->>DB: insertRequestLog (status = 'success')
    Runner->>JM: jobHandle.finish('completed')  [after DB commit]

    Note over Client,API: Client reconnects later
    Client->>API: GET /v1/sessions/:sessionId
    API->>DB: getSessionDetail (sessions + session_turns)
    API->>JM: attachLiveTurnState (inProgress + live partial text if running)
    API-->>Client: { inProgress: false, turns: [..., { status: 'success', assistantResponse }] }
```

Key lifecycle invariants:

- **Commit-before-release:** SQLite `session_turns` and `request_logs` are committed before `JobManager` releases the active job slot, so polling `GET /v1/sessions/:sessionId` never hits a gap between `inProgress: true` and the saved answer.
- **Startup crash recovery:** On boot, `reconcileInterruptedTurns()` flips any leftover `status = 'running'` turns from a crashed/restarted connector process to `aborted`.
- **Bounded detachment & explicit cancel:** Background turns remain bounded by `MAX_CONCURRENT_JOBS`, one active turn per session (`409 SESSION_BUSY`), `DEFAULT_TURN_TIMEOUT_MS`, `MAX_OUTPUT_CHARS`, `POST /admin/jobs/:id/cancel`, `DELETE /v1/sessions/:sessionId`, and `SecurityGuard.tripCutoff()`.
- **ID-scoped cache cleanup:** Eviction, TTL pruning, and `DELETE /v1/sessions/:sessionId` call `agy conversations clean --yes <id...>` only with validated `provider_conversation_id`s owned by `OneConnector`, leaving unrelated local `agy` conversations untouched.

## Security Measures

Because `OneConnector` bridges internet-facing apps to local AI CLIs on your host machine, every layer is designed fail-closed:

| Layer                           | Measure                                                                                  | How It Protects the Host                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Network Isolation**           | Dual-port loopback binding (`127.0.0.1` only)                                            | Port `4310` (Tunnel API) is the only port exposed via Cloudflare Tunnel; port `4311` (Admin Dashboard & Playground) is unreachable from the internet.                                                                                                                                                                                                                   |
| **Zero-Trust Auth**             | Fail-closed Cloudflare Access JWT (`jose` JWKS) + constant-time Bearer                   | When `Cf-Access-Jwt-Assertion` is present, signature, issuer, audience (`CF_ACCESS_AUD`), and `common_name` (`SOURCE_MAP`) must verify—never falling back to `LOCAL_API_KEY`. Stored tokens/client IDs are SHA-256 hashed.                                                                                                                                              |
| **Subprocess Isolation**        | Allowlisted child `env` + optional `AGY_HOME` + locked CLI settings                      | Spawns CLIs with only `PATH`, `HOME` (or isolated `AGY_HOME=./data/agy-home` so personal skills/MCPs never load), and explicit overrides—never leaking `process.env` secrets. Uses `--sandbox`, `--disable-slash-commands`, and `agy-settings.json` denying all CLI actions (`read_file(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)`, `command(*)`, `mcp(*)`). |
| **Session Scoping**             | Single enforced global profile + `(source_id, actor_key, provider)` lock                 | Rejects cross-source, cross-actor, or cross-provider `sessionId` resume attempts with `403` and logs hijack attempts.                                                                                                                                                                                                                                                   |
| **Prompt & Payload Guard**      | `16 KB` body limit + `4,000`-char prompt cap + pattern inspection + `<user_input>` fence | Rejects injection/exfiltration patterns (`<\/user_input>`, instruction overrides, `.env`/`~/.ssh` probing, shell RCE payloads) with `400 UNSAFE_PROMPT`, escapes literal tags, and caps output chars per turn (`MAX_OUTPUT_CHARS`).                                                                                                                                     |
| **Rate Limiting & Concurrency** | Per-actor sliding window + concurrency semaphore                                         | Limits each `X-End-User-Id` or HMAC-hashed `X-End-User-Ip` (`USER_RATE_LIMIT_MAX=20`/hr, raw IPs never stored) and caps concurrent CLI runs (`MAX_CONCURRENT_JOBS=2` → `429 BUSY`).                                                                                                                                                                                     |
| **Latched Self-Cutoff**         | Automatic circuit breaker persisted in SQLite                                            | Trips on unsafe prompts, repeated auth failures, session hijack attempts, rate-limit floods, global velocity spikes, or consecutive provider errors—cancelling active tunnel jobs and blocking tunnel traffic (`503 CUTOFF`) until manually resumed on `127.0.0.1:4311`.                                                                                                |
| **Model Pinning**               | `AGY_DEFAULT_MODEL` + `AGY_ALLOWED_MODELS` + `AGY_EFFORT`                                | External callers cannot override the model or effort in `/v1/chat/stream`; model allowlists and effort conflicts are validated at startup.                                                                                                                                                                                                                              |

## Requirements

- **Node.js** `>= 22.18` (uses built-in `node:sqlite` and native TypeScript execution)
- **pnpm** + **Vite+ (`vp`)**
- **Cloudflare CLI (`cf`)** (`v1.1.0+`) for Tunnel & Zero Trust Access provisioning (`cf tunnels run` bundles managed `cloudflared`)
- **Antigravity CLI (`agy`)** logged in (`agy login`, or `pnpm agy:login` when using isolated `AGY_HOME=./data/agy-home`)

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
```

## Integration Guide

> **Audience:** AI coding agents and engineers wiring a client application to `OneConnector`. Follow every step below; refer to [HTTP / SSE Wire Contract](#http--sse-wire-contract) for full payloads and [TypeScript Client Example](#typescript-client-example) for a reference implementation.

### 1. Architecture & Security Boundary

- **Proxy through your backend only:** Route all `OneConnector` calls through a server or edge Worker (e.g. `POST /api/ai`, `GET /api/ai/sessions/:sessionId`, `DELETE /api/ai/sessions/:sessionId`). Keep all credentials server-side; browser code must only talk to your app's own endpoints.
- **Global profile & model pinning:** `OneConnector` enforces a single global `profiles/` configuration and pinned model server-side. Omit `profileId`, model overrides, and `systemContext` (rejected with `400` unless explicitly enabled).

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

1. **Stream a turn — `POST /v1/chat/stream`**
   - Body: `{ "provider": "antigravity", "userPrompt": "...", "sessionId"?: "<uuid>", "generateTitle"?: true }` (`userPrompt` ≤ 4,000 chars, total body ≤ 16 KB; use `"mock"` in local offline dev when `ENABLE_MOCK_PROVIDER=true`).
   - Omit `sessionId` on the first turn; pass the returned UUID on follow-up turns.
   - Response is `text/event-stream`. Parse `data: <json>` lines and ignore keepalive comment lines starting with `:`:
     - `meta`: `{ type: "meta", requestId, sessionId, provider, title? }` — **persist `sessionId` immediately** (before `done`) so interrupted first turns can recover.
     - `delta`: `{ type: "delta", text }` — append `text` to the active assistant message.
     - `done`: `{ type: "done", sessionId, title?, usage? }` — finalize the turn and persist `title` if present.
     - `error`: `{ type: "error", code, message }` — handle per the Error Matrix below.
2. **Sync / recover a session — `GET /v1/sessions/:sessionId`**
   - Returns `{ sessionId, provider, title, inProgress, requestCount, totalInputTokens, totalOutputTokens, createdAt, updatedAt, turns }`.
   - Use on page reload, SSE disconnect, or `409 SESSION_BUSY`.
3. **Delete a session — `DELETE /v1/sessions/:sessionId`**
   - Deletes SQLite history, cancels any running turn on that session, and cleans the provider cache. Treat `404` as idempotent success.
4. **Health check — `GET /health`**
   - Passive readiness check (no auth required, never spawns a CLI turn).

### 5. Reconnect & Error Handling Matrix

| Condition / HTTP Status                    | Error `code`                            | Required Client Behavior                                                                                                                                                                                          |
| ------------------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSE disconnect, app backgrounded, or `409` | `SESSION_BUSY`                          | Call `GET /v1/sessions/:sessionId`. While `inProgress === true` (latest turn `status === "running"`), render its `assistantResponse` as live partial output and poll every `1.5–2s` until `inProgress === false`. |
| `404` or SSE `error`                       | `SESSION_NOT_FOUND` / `SESSION_EXPIRED` | Clear the stored `sessionId` and start a fresh turn (session was evicted by the per-user cap or deleted).                                                                                                         |
| `429`                                      | `BUSY` / `RATE_LIMITED`                 | Show retryable busy/rate-limit feedback; respect the `Retry-After` response header when present.                                                                                                                  |
| `503`                                      | `CUTOFF`                                | Show temporary service pause; do not tight-loop retry.                                                                                                                                                            |
| `403`                                      | `UNSAFE_PROMPT`                         | Reject the prompt in UI; do not auto-retry.                                                                                                                                                                       |
| `401` / `403`                              | _(auth / scope error)_                  | Verify Access/Bearer credentials and ensure `X-End-User-Id` / `X-End-User-Ip` match the session owner.                                                                                                            |
| `400` / `413`                              | _(validation / size)_                   | Enforce `userPrompt` ≤ 4,000 chars and request body ≤ 16 KB client-side.                                                                                                                                          |

### 6. Implementation Checklist

An integration is complete when all of the following are verified:

- [ ] Server/Worker proxy routes exist for chat stream (`POST`), session sync (`GET`), and session delete (`DELETE`) with zero credentials in browser bundles.
- [ ] Auth headers switch cleanly between local Bearer (`http://127.0.0.1:4310`) and production Cloudflare Access Service Token headers via env vars.
- [ ] `X-Request-Id`, `X-Source-Feature`, and consistent `X-End-User-Id` / `X-End-User-Ip` headers are forwarded on every request.
- [ ] SSE parser handles chunk boundaries, ignores `:` heartbeat comments, persists `meta.sessionId` immediately on `meta`, streams `delta.text`, and saves `done.title`.
- [ ] Dropped streams and `409 SESSION_BUSY` fall back to polling `GET /v1/sessions/:sessionId` until `inProgress === false`.
- [ ] Deleting a chat calls `DELETE /v1/sessions/:sessionId` (treating `404` as success), and `404 SESSION_NOT_FOUND` / `SESSION_EXPIRED` clears stale `sessionId` state.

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

curl -N -X POST http://127.0.0.1:4310/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <YOUR_LOCAL_API_KEY>" \
  -d '{"provider":"mock","userPrompt":"Hello!","generateTitle":true}'
```

## HTTP / SSE Wire Contract

### `POST /v1/chat/stream`

Creates a new session (when `sessionId` is omitted) or continues an existing session (when `sessionId` is provided). Unknown `sessionId` values return **`404`** (`SESSION_NOT_FOUND`); concurrent turns on the same session return **`409`** (`SESSION_BUSY`).

**Request JSON:**

```json
{
  "provider": "antigravity",
  "userPrompt": "What services do you offer?",
  "sessionId": "optional-existing-session-uuid",
  "generateTitle": true
}
```

- `sessionId` _(optional)_ — omit to start a new session; pass an existing UUID to continue that thread.
- `generateTitle` _(optional, default `false`)_ — opt-in LLM title generation. Returns an updated `title` (≤ 60 chars, keyword-style for dense multi-topic context) in the `done` SSE event and persists it on the session without leaking tags into streamed `delta` text.

Optional headers:

- `X-Request-Id` — echoed back and persisted for cross-system tracing
- `X-Source-Feature` — feature tag recorded in request logs
- `X-End-User-Id` — optional end-user identifier forwarded by an authenticated client app for per-user rate limiting (default `20` requests/hour)
- `X-End-User-Ip` — optional visitor IP forwarded by an authenticated client app (e.g. from `CF-Connecting-IP`); `one-connector` immediately hashes it with `HMAC-SHA256` before storing `actor_key` so raw IPs are never persisted

**Response (`Content-Type: text/event-stream`):**

```json
{ "type": "meta", "requestId": "...", "sessionId": "uuid", "provider": "antigravity", "title": "Previous Title" }
{ "type": "delta", "text": "We offer..." }
{ "type": "done", "sessionId": "uuid", "title": "Updated Context Title", "usage": { "inputTokens": 120, "outputTokens": 45 } }
{ "type": "error", "code": "BUSY" | "TIMEOUT" | "PROVIDER_ERROR" | "SESSION_EXPIRED" | "SESSION_NOT_FOUND" | "SESSION_BUSY" | "CANCELLED" | "RATE_LIMITED" | "CUTOFF" | "UNSAFE_PROMPT", "message": "..." }
```

### `GET /v1/sessions/:sessionId`

Retrieves a session's metadata (including the latest `title`, `inProgress` flag, and token totals) and its ordered conversation `turns` (`userPrompt` + clean `assistantResponse`). When a detached turn is still running after an SSE disconnect, `inProgress` is `true` and the latest turn has `status: "running"` with the partial `assistantResponse` buffered so far. Strictly scoped to the authenticated `sourceId` and `X-End-User-Id` (`403` on cross-source/cross-user access, `404` if not found or evicted).

```json
{
  "sessionId": "uuid",
  "provider": "antigravity",
  "title": "Cloudflare Tunnel · Zero Trust",
  "inProgress": false,
  "requestCount": 2,
  "totalInputTokens": 240,
  "totalOutputTokens": 90,
  "createdAt": "2026-12-17 04:00:00",
  "updatedAt": "2026-12-17 04:01:00",
  "turns": [
    {
      "requestId": "...",
      "userPrompt": "Explain Cloudflare Tunnel",
      "assistantResponse": "Cloudflare Tunnel creates...",
      "status": "success",
      "createdAt": "2026-12-17 04:00:05"
    }
  ]
}
```

### `DELETE /v1/sessions/:sessionId`

Deletes a session and its `session_turns` from SQLite, cancels any in-progress turn on that session, and removes the corresponding conversation from `agy`'s local cache (`agy conversations clean --yes <id>`). Strictly scoped to the authenticated `sourceId` and `X-End-User-Id` (`403` on mismatch, `404` `SESSION_NOT_FOUND` if already deleted or evicted).

```json
{ "ok": true, "sessionId": "uuid" }
```

### `GET /health`

Strictly passive—never spawns a CLI turn or interactive login. Returns uptime, active job counts, and cached provider status snapshots.

### Admin Endpoints (`127.0.0.1:4311` only)

- `GET /` (React Monitoring Dashboard — live sessions, logs, active jobs, and local playground)
- `GET /admin/status`
- `GET /admin/summary?window=24h|7d&source=...&hideLocal=true|false`
- `GET /admin/sessions?source=...&profile=...&hideLocal=true|false&limit=50&offset=0`
- `GET /admin/sessions/:sessionId` & `DELETE /admin/sessions/:sessionId`
- `GET /admin/logs?source=...&profile=...&status=...&sessionId=...&hideLocal=true|false&limit=50&offset=0`
- `GET /admin/jobs` & `POST /admin/jobs/:id/cancel`
- `GET /admin/security`, `POST /admin/security/cutoff`, & `POST /admin/security/resume`
- `POST /admin/providers/:id/probe`
- `GET /admin/events` (SSE live job, log, & security updates)
- `POST /admin/playground/stream`

## TypeScript Client Example

Any backend or edge app (Cloudflare Worker, Next.js API route, Hono service, etc.) can stream from `OneConnector` using standard `fetch` + `ReadableStream`:

```ts
export async function streamFromOneConnector(params: {
  baseUrl: string; // e.g. "https://connector.example.com" or "http://127.0.0.1:4310"
  userPrompt: string;
  sessionId?: string;
  generateTitle?: boolean;
  endUserId?: string;
  endUserIp?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  bearerToken?: string;
  signal?: AbortSignal;
  onDelta: (text: string) => void;
  onMeta?: (meta: {
    requestId: string;
    sessionId: string;
    provider: string;
    title?: string;
  }) => void;
  onDone?: (done: {
    sessionId: string;
    title?: string;
    usage?: { inputTokens?: number; outputTokens?: number };
  }) => void;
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

  if (params.endUserId) headers["X-End-User-Id"] = params.endUserId;
  if (params.endUserIp) headers["X-End-User-Ip"] = params.endUserIp;

  const res = await fetch(`${params.baseUrl}/v1/chat/stream`, {
    method: "POST",
    headers,
    signal: params.signal,
    body: JSON.stringify({
      provider: "antigravity",
      userPrompt: params.userPrompt,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.generateTitle ? { generateTitle: true } : {}),
    }),
  });

  if (!res.ok || !res.body) {
    const errText = await res.text();
    throw new Error(`OneConnector error (${res.status}): ${errText}`);
  }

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
      const event = JSON.parse(line.slice(5).trim()) as
        | {
            type: "meta";
            requestId: string;
            sessionId: string;
            provider: string;
            title?: string;
          }
        | { type: "delta"; text: string }
        | {
            type: "done";
            sessionId: string;
            title?: string;
            usage?: { inputTokens?: number; outputTokens?: number };
          }
        | { type: "error"; code: string; message: string };

      if (event.type === "meta") params.onMeta?.(event);
      else if (event.type === "delta") params.onDelta(event.text);
      else if (event.type === "done") params.onDone?.(event);
      else if (event.type === "error") throw new Error(`${event.code}: ${event.message}`);
    }
  }
}
```

## Global Profile

All client applications share a single enforced global profile under `profiles/`:

```text
profiles/
├── AGENTS.md           # Global persona and strict safety rules
└── agy-settings.json   # Locked-down CLI permissions (deny shell/write)
```

Sessions (`sessionId`) are bound to `(source_id, provider_instance_id)` in SQLite—cross-source resume or read attempts are rejected with `403`.

## Cloudflare Tunnel & Zero Trust Setup

See [docs/cf-setup.md](./docs/cf-setup.md) for step-by-step `cf` CLI commands (with `--dry-run` previews) to provision a named Tunnel, DNS CNAME, Service Token, and Access policy.

## License

[MIT](./LICENSE)
