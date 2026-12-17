# OneConnector

A connector layer that exposes local AI agent CLIs behind **Cloudflare Tunnel** as protected Zero-Trust endpoints for authorized apps.

Built with **TypeScript**, **Hono**, **Zod**, **Node `node:sqlite`**, and **Vite+ (`vp`)**.

## Table of Contents

- [Supported Agents](#supported-agents)
- [Why OneConnector?](#why-oneconnector)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Running Locally](#running-locally)
- [HTTP / SSE Wire Contract](#http--sse-wire-contract)
- [Multi-Project Profiles](#multi-project-profiles)
- [Cloudflare Tunnel & Zero Trust Setup](#cloudflare-tunnel--zero-trust-setup)
- [License](#license)

## Supported Agents

| Agent                       | Provider ID   | Status             | Notes                                                         |
| --------------------------- | ------------- | ------------------ | ------------------------------------------------------------- |
| **Antigravity CLI (`agy`)** | `antigravity` | ✅ Supported       | NDJSON streaming, `--sandbox`, session resume                 |
| **Claude Code (`claude`)**  | `claude-code` | 🚧 Planned         | Driver seam ready in `@one-connector/provider-core`           |
| **Mock Driver (dev/test)**  | `mock`        | ✅ Supported (dev) | Deterministic offline streaming (`ENABLE_MOCK_PROVIDER=true`) |

## Why OneConnector?

Running an AI CLI on your own machine behind Cloudflare Tunnel lets edge Workers or static sites stream responses without managing GPU servers or third-party proxy fees—but exposing a local CLI directly is risky. `OneConnector` adds the thin safety and observability layer in between:

- **Dual-Port Isolation (Loopback Only):**
  - `127.0.0.1:4310` (**Tunnel API**) — mapped to Cloudflare Tunnel (`/health`, `/v1/chat/stream`).
  - `127.0.0.1:4311` (**Admin API**) — local-only (`/admin/summary`, `/admin/logs`, `/admin/jobs`, `/admin/events`, `/admin/playground/stream`), never exposed through the tunnel.
- **Fail-Closed Zero Trust Auth:** Verifies `Cf-Access-Jwt-Assertion` signatures via Cloudflare Access JWKS (`jose`) and maps Service Token `common_name` values to caller labels (`SOURCE_MAP`)—never falling back to local Bearer keys when an Access header is present.
- **Profile & Subprocess Sandboxing:**
  - Profiles live in `profiles/<profileId>/` with `AGENTS.md` instructions and locked-down CLI permissions (`agy-settings.json`), validated against path traversal.
  - Child processes receive only an allowlisted environment (`PATH`, `HOME`, explicit overrides)—host secrets never bleed into CLI subprocesses.
  - Untrusted user prompts are fenced in `<user_input>...</user_input>` with literal delimiter tags escaped.
- **Pluggable Provider Seam:** `ProviderDriver` / `ProviderInstance` separation in `@one-connector/provider-core` lets new CLI or ACP drivers drop in without touching server routing. Includes a dev-only `mock` driver (`ENABLE_MOCK_PROVIDER=true`).
- **Process Lifecycle & SQLite Observability:** Concurrency semaphore (`429 BUSY`), early-stop `AbortController` cancellation with POSIX process-group cleanup (`SIGINT` → `SIGKILL`), 15s SSE keepalive heartbeats, and `node:sqlite` WAL request logs + scoped session mapping.

## Architecture

One-way dependency graph:

```text
packages/contracts             Zod wire & admin schemas (browser-safe)
        ▲
packages/provider-core         ProviderDriver/Instance, Registry, env allowlist, prompt fence, process guard, mock driver
        ▲
packages/provider-antigravity  Antigravity (`agy`) CLI driver, NDJSON stream parser, doctor script
        ▲
apps/connector                 Dual-port Hono server (:4310 Tunnel API, :4311 Admin API), fail-closed auth, node:sqlite WAL
```

## Requirements

- **Node.js** `>= 22.18` (uses built-in `node:sqlite` and native TypeScript execution)
- **pnpm** + **Vite+ (`vp`)**
- **Cloudflare CLI (`cf`)** (`v1.1.0+`) for Tunnel & Zero Trust Access provisioning (`cf tunnels run` bundles managed `cloudflared`)
- **Antigravity CLI (`agy`)** logged in on the host (`agy login`)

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

Verify your workspace and local `agy` setup:

```bash
vp check
vp test run
pnpm doctor:antigravity   # runs a live isolated turn against profiles/example
```

## Running Locally

```bash
# Start dual-port server (127.0.0.1:4310 & 127.0.0.1:4311)
pnpm start                # or `pnpm dev` for watch mode

# Expose port 4310 via your named Cloudflare Tunnel (optional, in a second terminal)
pnpm start:tunnel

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
  -d '{"profileId":"example","provider":"mock","userPrompt":"Hello!"}'
```

## HTTP / SSE Wire Contract

### `POST /v1/chat/stream`

**Request JSON:**

```json
{
  "profileId": "example",
  "provider": "antigravity",
  "userPrompt": "What services do you offer?",
  "sessionId": "optional-oneconnector-session-uuid"
}
```

Optional headers: `X-Request-Id` (echoed back and persisted for cross-system tracing) and `X-Source-Feature`.

**Response (`Content-Type: text/event-stream`):**

```json
{ "type": "meta", "requestId": "...", "sessionId": "uuid", "provider": "antigravity" }
{ "type": "delta", "text": "We offer..." }
{ "type": "done", "sessionId": "uuid", "usage": { "inputTokens": 120, "outputTokens": 45 } }
{ "type": "error", "code": "BUSY" | "TIMEOUT" | "PROVIDER_ERROR" | "SESSION_EXPIRED" | "CANCELLED", "message": "..." }
```

### `GET /health`

Strictly passive—never spawns a CLI turn or interactive login. Returns uptime, active job counts, and cached provider status snapshots.

### Admin Endpoints (`127.0.0.1:4311` only)

- `GET /admin/summary?window=24h|7d&source=...&hideLocal=true|false`
- `GET /admin/logs?source=...&profile=...&status=...&limit=50&offset=0`
- `GET /admin/jobs` & `POST /admin/jobs/:id/cancel`
- `POST /admin/providers/:id/probe`
- `GET /admin/events` (SSE live job updates)
- `POST /admin/playground/stream`

## Multi-Project Profiles

Each client application gets its own folder under `profiles/<profileId>/` (only `profiles/example/` is tracked in git; custom profiles are git-ignored by default):

```text
profiles/
└── my-app/
    ├── AGENTS.md           # Persona and strict domain rules
    └── agy-settings.json   # Locked-down CLI permissions (deny shell/write)
```

Sessions (`sessionId`) are bound to `(source_id, profile_id, provider_instance_id)` in SQLite—cross-project or cross-source resume attempts are rejected with `403`.

## Cloudflare Tunnel & Zero Trust Setup

See [docs/cf-setup.md](./docs/cf-setup.md) for step-by-step `cf` CLI commands (with `--dry-run` previews) to provision a named Tunnel, DNS CNAME, Service Token, and Access policy.

## License

[MIT](./LICENSE)
