# OneConnector — TODO (Deferred / Post-MVP)

## Phase 1B — Local React Monitoring Dashboard (`apps/web`)

- Scaffold Vite+ (`vp`) + React + TypeScript + Tailwind CSS + TanStack Query in `apps/web`, importing schemas/types from `@one-connector/contracts`.
- Proxy `/admin/*` to `http://127.0.0.1:4311` in dev; build to `apps/web/dist` (already served by `apps/connector` on port `4311` only).
- Views:
  - Overview & Live Monitor (source filter, "Hide local tests" toggle, live jobs + Cancel Job via `/admin/events`, manual Run Probe).
  - Execution Log Viewer (filterable table + expandable drawer for `prompt_preview`, `session_id`, `error_message`, `stderr_tail`).
  - Local Playground & Profile Inspector (`/admin/playground/stream`).

## Local Host Always-On Resilience (macOS — Optional Later)

_(Not configured on the host yet while in hobby stage.)_

- Create user `launchd` agents (`~/Library/LaunchAgents/`) with `KeepAlive: true` and explicit `PATH` (`$HOME/.local/share/vite-plus/bin:$HOME/.local/bin:$HOME/Library/pnpm/bin:/opt/homebrew/bin:/usr/bin:/bin`) for:
  1. `pnpm start` (`apps/connector`)
  2. `pnpm start:tunnel` (`cf tunnels run`)
- Prevent macOS idle sleep from dropping the tunnel (`caffeinate -s` or System Settings → Energy).
- If `--post-quantum` is desired on the tunnel daemon, optionally install standalone `cloudflared` via `brew install cloudflared` and run `cloudflared tunnel run --post-quantum --token ...`.

## Future Provider Transports

- Add `packages/provider-acp` (`agy acp` and other ACP-compatible agents) implementing `ProviderDriver` from `@one-connector/provider-core` without changing `apps/connector` routing.
- Verify whether `agy-settings.json` needs additional keys to suppress global user MCP servers / `~/.gemini/AGENTS.md` if `agy` adds an explicit isolation flag in a future release.
