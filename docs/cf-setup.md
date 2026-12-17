# Cloudflare Tunnel & Zero Trust Setup (`cf` CLI)

`OneConnector` uses Cloudflare's official **`cf` CLI** (`v1.1.0+`), which ships with a managed `cloudflared` binary (`cf tunnels run`).

> Always preview mutating commands with `--dry-run` first and inspect exact schemas with `cf schema <command>` or `cf <command> --help`.

## 0. Verify Sign-In

```bash
cf auth whoami
```

## 1. Quick Temporary Tunnel (Local Smoke Test)

Expose `127.0.0.1:4310` (Tunnel API only — never `4311`) via a temporary `trycloudflare.com` URL:

```bash
cf tunnels quick-start http://127.0.0.1:4310
```

## 2. Provision Named Tunnel & Ingress (`connector.example.com`)

1. **Create the named tunnel** (preview first with `--dry-run`):

   ```bash
   cf tunnels create --name one-connector --config-source cloudflare --dry-run
   cf tunnels create --name one-connector --config-source cloudflare
   ```

   Record the returned `<TUNNEL_ID>`.

2. **Pin ingress strictly to `http://127.0.0.1:4310`** (never expose port `4311`):

   ```bash
   cf tunnels config update <TUNNEL_ID> \
     --tunnel-config-ingress '[{"hostname":"connector.example.com","service":"http://127.0.0.1:4310"},{"service":"http_status:404"}]'
   ```

3. **Create DNS CNAME record** on `example.com`:

   ```bash
   cf dns records create -z example.com \
     --body '{"type":"CNAME","name":"connector","content":"<TUNNEL_ID>.cfargotunnel.com","proxied":true}' \
     --dry-run
   ```

   Re-run without `--dry-run` once verified.

## 3. Provision Zero Trust Service Token & Access Policy

1. **Create a Service Token** for your client app (for example `my-app-prod`):

   ```bash
   cf zero-trust access service-tokens create --name my-app-prod --dry-run
   cf zero-trust access service-tokens create --name my-app-prod
   ```

   Save `client_id` and `client_secret` immediately (the secret is shown once):
   - In your edge Worker / client app: store as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
   - In `one-connector/.env`: add `SOURCE_MAP={"<client_id>":"my-app-prod"}`.

2. **Create a Reusable Service Auth Policy + Access Application** for `connector.example.com`:

   ```bash
   cf zero-trust access policies create \
     --name "Allow my-app-prod service token" \
     --decision non_identity \
     --include '[{"service_token":{"token_id":"<TOKEN_ID>"}}]'

   cf zero-trust access applications create \
     --body '{"name":"OneConnector","domain":"connector.example.com","type":"self_hosted","session_duration":"24h","policies":["<POLICY_ID>"]}'
   ```

   Set the returned `aud` tag into `.env` as `CF_ACCESS_AUD`, and your Zero Trust team domain as `CF_ACCESS_TEAM_DOMAIN=<your-team>.cloudflareaccess.com`.

## 4. Run the Tunnel

```bash
pnpm start:tunnel
# runs: cf tunnels run "${CLOUDFLARED_TUNNEL_NAME:-one-connector}"
```

Verify unauthenticated access is blocked at the edge by Cloudflare Access (`403` / `302`):

```bash
curl -i https://connector.example.com/health
```
