# OneConnector — TODO (Optional / Later)

- **Auto-start & keep alive on macOS (`launchd` agents):** Right now if you close your terminal, reboot your Mac, or something crashes, `pnpm start` and `pnpm start:tunnel` die until you start them again. Drop two tiny `.plist` files in `~/Library/LaunchAgents/` with `KeepAlive: true` and an explicit `PATH` (`$HOME/.local/share/vite-plus/bin:$HOME/.local/bin:$HOME/Library/pnpm/bin:/opt/homebrew/bin:/usr/bin:/bin`) so macOS babysits both processes in the background like a real server.

- **Quantum-resistant tunnel flex (`cloudflared --post-quantum`):** `pnpm start:tunnel` (`cf tunnels run`) already uses normal TLS and works great. If you ever want post-quantum encryption on the tunnel handshake ("harvest now, decrypt later" protection), `brew install cloudflared` and run `cloudflared tunnel run --post-quantum --token ...` directly. Pure bonus flex, totally optional.

- **Upstream `agy` global-ignore flag check (optional extra layer):** `AGY_HOME=./data/agy-home` already isolates OneConnector from your personal `~/.agents/skills`, `~/.gemini/AGENTS.md`, and personal MCP servers once you run `pnpm agy:login`, and `profiles/agy-settings.json` denies all tools (`["*"]`). If a future `agy` release adds a native `--no-user-config` / skill-disable flag so you don't even need a separate `AGY_HOME` login, we can switch to that too.
