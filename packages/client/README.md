# `@one-connector/client`

Zero-dependency TypeScript client SDK and Cloudflare Worker / Fetch proxy helper for [OneConnector](https://github.com/max8hine/one-connector).

## Install

### From GitHub with pnpm (pinned to a release tag)

```bash
pnpm add "github:max8hine/one-connector#v0.1.0&path:packages/client"
```

Or install the GitHub Release tarball (works with `pnpm`, `npm`, and `bun`):

```bash
pnpm add https://github.com/max8hine/one-connector/releases/download/v0.1.0/one-connector-client-0.1.0.tgz
```

> TypeScript types (`.d.ts`) are bundled directly inside `@one-connector/client`—no separate `@types` package or `-D` flag needed.

## Usage

```ts
import { OneConnectorClient, createOneConnectorProxyHandler } from "@one-connector/client";

const client = new OneConnectorClient({
  baseUrl: process.env.ONECONNECTOR_URL!,
  cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID,
  cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
});

const result = await client.streamChat({
  userPrompt: "Hello!",
  endUserId: "user-123",
  generateTitle: true,
  generateFollowUps: true,
  onMeta: ({ sessionId }) => console.log("session:", sessionId),
  onDelta: (text) => process.stdout.write(text),
});
console.log(result.title, result.followUps);
```

## License

MIT © maxshine
