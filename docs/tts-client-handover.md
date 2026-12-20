# Client Handover: OneConnector TTS API (`POST /v1/audio/speech`)

This note covers everything a client app needs to synthesize speech via `one-connector` using **Gemini 3.8 Flash-Lite TTS** (`gemini-3.8-flash-lite-tts`).

## Endpoint & Base URL

- **Synthesis**: `POST /v1/audio/speech`
- **Model discovery**: `GET /v1/models` (advertises `gemini-3.8-flash-lite-tts` with `owned_by: "google-gemini"` when TTS is enabled)
- **Health check**: `GET /health` (unauthenticated; check `providers` entry with `instanceId: "tts"` and `status: "ready"`)
- **Base URL**:
  - Local dev: `http://127.0.0.1:4310`
  - Production (Cloudflare Tunnel): your connector tunnel hostname

> `gemini-3.8-flash-lite-tts` is audio-only. Sending it (or `"tts"`) to `POST /v1/chat/completions` returns `404 model_not_found`.

## Authentication & Headers

| Header                                            | Required                           | Purpose                                                                                  |
| ------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `Content-Type`                                    | Yes                                | `application/json`                                                                       |
| `CF-Access-Client-Id` / `CF-Access-Client-Secret` | Tunnel                             | Cloudflare Access Service Token headers (or `Cf-Access-Jwt-Assertion`)                   |
| `Authorization`                                   | Local (or if `TUNNEL_API_KEY` set) | `Bearer <LOCAL_API_KEY>` (or `TUNNEL_API_KEY` on tunnel traffic)                         |
| `X-End-User-Id`                                   | Recommended                        | Scopes per-user rate limiting (falls back to hashed `X-End-User-Ip`, then source bucket) |
| `X-End-User-Ip`                                   | Optional                           | Used for actor rate limiting when `X-End-User-Id` is omitted                             |
| `X-Source-Feature`                                | Optional                           | Attribution label in logs (max 64 chars, defaults to `"audio-speech"`)                   |
| `X-Request-Id`                                    | Optional                           | Correlation ID echoed back on the response (UUID generated if omitted)                   |

## Request Body

Maximum HTTP body size is **16 KB** (`413 request_too_large` if exceeded).

```json
{
  "input": "We pulled off the launch! <laugh> Amazing work!</laugh>",
  "voice": "Kore",
  "emotion": "excited",
  "instructions": "Warm and energetic, slightly brisk pace"
}
```

| Field          | Type     | Required | Constraints & Behavior                                                                                                                                                                                              |
| -------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`        | `string` | Yes      | Trimmed, non-empty, max `4096` chars by default (server-configurable via `TTS_MAX_INPUT_CHARS`, hard cap `8192`). Inline vocal tags pass through verbatim.                                                          |
| `voice`        | `string` | No       | Max `64` chars. Defaults to server `TTS_DEFAULT_VOICE` (`"Kore"`). Case-insensitive match against the 30 prebuilt Gemini TTS voices or aliases in `TTS_VOICE_ALIAS_MAP`. Unknown values return `400 invalid_voice`. |
| `emotion`      | `string` | No       | Trimmed, max `100` chars. Mapped into Gemini `speech_metadata.style` (`Emotion: <emotion>`).                                                                                                                        |
| `instructions` | `string` | No       | Trimmed, max `500` chars. Combined with `emotion` into `speech_metadata.style` (`Emotion: <emotion>. <instructions>` when both are set).                                                                            |

**Silently ignored OpenAI fields**: `model`, `response_format`, `stream_format`, `stream`, and `speed` are accepted and stripped so standard OpenAI SDK clients work without failing validation. The server always enforces:

- `model`: `"gemini-3.8-flash-lite-tts"`
- `response_format`: `"wav"` (requests clean `audio/l16` 24 kHz 16-bit mono LE PCM upstream and prepends a single 44-byte streaming WAV header downstream — avoids Gemini's embedded `C2PA` metadata chunk in streamed `audio/wav`)
- `stream_format`: `"audio"` (chunked raw binary stream)

### Inline Vocal Tags

Include these directly inside `input`; they are forwarded untouched to Gemini TTS:

- `<laugh>`, `<sigh>`, `<cough>`, `<breath>`, `<short pause>`, `|mhm|`

## Response Format

### Success (`200 OK`)

- `Content-Type: audio/wav`
- `Cache-Control: no-store`
- `X-Request-Id: <requestId>`
- Body: **chunked binary WAV audio stream** (one clean 44-byte RIFF/WAVE header for 24 kHz, 16-bit mono LE PCM with `0xFFFFFFFF` streaming lengths, followed by continuous PCM frames — zero embedded `C2PA` metadata). Note: some strict decoders expect finalized RIFF sizes after buffering the full stream, though browsers, `afinfo`/`afplay`, and streaming players handle it directly.
- Stateless: no audio is cached server-side, and `store: false` is sent to Gemini.

### Pre-Header Error Buffering

The connector awaits the first event from Gemini before returning `200 OK`. Immediate upstream errors (bad key, `429`, timeout before first byte, empty stream) return a proper `4xx`/`5xx` HTTP status with an OpenAI-formatted JSON body instead of a broken `200 OK` audio stream:

```json
{
  "error": {
    "message": "TTS service is currently busy; please retry shortly.",
    "type": "rate_limit_error",
    "param": null,
    "code": "server_busy"
  }
}
```

If an error occurs **after** the first audio chunk has already been flushed (`200 OK`), the HTTP stream terminates with an error, so clients should handle mid-stream read errors gracefully.

### Error Matrix

| Status | `error.code`                       | When it happens                                                                                                  | Client action                           |
| ------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `400`  | `invalid_json` / `invalid_request` | Malformed JSON, empty `input`, or length exceeded                                                                | Fix payload; do not retry blindly       |
| `400`  | `invalid_voice`                    | Unknown `voice` name (not in the 30 voices or alias map)                                                         | Choose a valid voice name               |
| `400`  | `unsupported`                      | Upstream rejected an unsupported request option                                                                  | Fix request payload                     |
| `401`  | `invalid_api_key`                  | Missing or invalid auth token / Access JWT                                                                       | Fix auth headers                        |
| `403`  | `forbidden`                        | Access denied by auth layer                                                                                      | Check service token / Access policy     |
| `403`  | `unsafe_prompt`                    | `input`, `emotion`, or `instructions` matched a safety pattern (e.g. secret names like `GEMINI_API_KEY`, `.env`) | Do not retry; sanitize input            |
| `413`  | `request_too_large`                | HTTP body exceeded 16 KB                                                                                         | Shorten text / split into chunks        |
| `429`  | `rate_limit_exceeded`              | Per-actor or global rate limit hit (upstream `429` also maps here)                                               | Honor `Retry-After` header with backoff |
| `429`  | `server_busy`                      | TTS concurrency pool is full (`TTS_MAX_CONCURRENT_JOBS`, default `4`; independent from chat slots)               | Retry shortly with jitter               |
| `502`  | `provider_error`                   | Upstream Gemini error or empty audio stream                                                                      | Retry with backoff                      |
| `503`  | `tts_unavailable`                  | TTS provider is disabled or missing `GEMINI_API_KEY`                                                             | Surface config/outage state             |
| `503`  | `cutoff`                           | Connector emergency cutoff is active                                                                             | Stop traffic until operator resumes     |
| `503`  | `cancelled`                        | Request was aborted or cancelled                                                                                 | Stop or retry if user-initiated         |
| `504`  | `timeout`                          | Exceeded `TTS_TIMEOUT_MS` (default `30000` ms)                                                                   | Retry with shorter input or backoff     |

## Usage Examples

### TypeScript (`fetch` streaming)

```ts
const controller = new AbortController();

const res = await fetch(`${CONNECTOR_URL}/v1/audio/speech`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    // Local dev:
    Authorization: `Bearer ${LOCAL_API_KEY}`,
    // Production tunnel (replace Authorization unless TUNNEL_API_KEY is also set):
    // "CF-Access-Client-Id": CF_ACCESS_CLIENT_ID,
    // "CF-Access-Client-Secret": CF_ACCESS_CLIENT_SECRET,
    "X-End-User-Id": userId,
    "X-Source-Feature": "voice-reply",
  },
  body: JSON.stringify({
    input: "Hey! <laugh> Everything is working now.</laugh>",
    voice: "Kore",
    emotion: "warm",
    instructions: "Natural conversational delivery",
  }),
  signal: controller.signal,
});

if (!res.ok) {
  const err = (await res.json()) as {
    error?: { code?: string; message?: string; type?: string };
  };
  const retryAfter = res.headers.get("Retry-After");
  throw new Error(
    `TTS failed (${res.status} ${err.error?.code ?? "unknown"}): ${err.error?.message ?? ""}${retryAfter ? ` [retry-after=${retryAfter}s]` : ""}`,
  );
}

// res.headers.get("Content-Type") === "audio/wav" (binary WAV stream)
// Stream chunks directly to your audio consumer:
const reader = res.body!.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  // value is a Uint8Array of WAV audio bytes
  playOrForwardWavChunk(value);
}
```

### OpenAI SDK Note

The OpenAI SDK works out of the box if pointed at `baseURL: "${CONNECTOR_URL}/v1"`, though standard SDK typings don't include `emotion` or `instructions` (and server-hardcoded `model`, `response_format`, `stream_format`, `stream`, `speed` will be ignored):

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: `${CONNECTOR_URL}/v1`,
  apiKey: LOCAL_API_KEY,
});

const response = await client.audio.speech.create({
  model: "gemini-3.8-flash-lite-tts",
  voice: "Kore",
  input: "Hello from the OpenAI SDK!",
});
const wavBytes = new Uint8Array(await response.arrayBuffer());
```

### Quick `curl` Smoke Test

```bash
# 1. Confirm TTS provider is ready
curl -s http://127.0.0.1:4310/health | jq '.providers[] | select(.instanceId=="tts")'

# 2. Confirm model discovery
curl -s -H "Authorization: Bearer $LOCAL_API_KEY" http://127.0.0.1:4310/v1/models | jq '.data[] | select(.id=="gemini-3.8-flash-lite-tts")'

# 3. Synthesize speech
curl -sS -X POST http://127.0.0.1:4310/v1/audio/speech \
  -H "Authorization: Bearer $LOCAL_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input":"We pulled off the launch! <laugh> Amazing work!</laugh>","voice":"Kore","emotion":"excited","instructions":"Warm and energetic"}' \
  --output test.wav
```

## Available Gemini TTS Voices (30)

Matching is case-insensitive (`"kore"`, `"Kore"`, `"KORE"` all resolve to `"Kore"`).

|             |                 |                |             |              |               |
| ----------- | --------------- | -------------- | ----------- | ------------ | ------------- |
| `Zephyr`    | `Puck`          | `Charon`       | `Kore`      | `Fenrir`     | `Leda`        |
| `Orus`      | `Aoede`         | `Callirrhoe`   | `Autonoe`   | `Enceladus`  | `Iapetus`     |
| `Umbriel`   | `Algieba`       | `Despina`      | `Erinome`   | `Algenib`    | `Rasalgethi`  |
| `Laomedeia` | `Achernar`      | `Alnilam`      | `Schedar`   | `Gacrux`     | `Pulcherrima` |
| `Achird`    | `Zubenelgenubi` | `Vindemiatrix` | `Sadachbia` | `Sadaltager` | `Sulafat`     |

## Integration Checklist

- [ ] Use `POST /v1/audio/speech` and handle responses as chunked `audio/wav` streams (buffer if your player requires a finalized RIFF size header).
- [ ] Do not rely on sending `model`, `response_format`, `stream_format`, `stream`, or `speed` — they are ignored.
- [ ] Pass `X-End-User-Id` (or `X-End-User-Ip`) so one user can't exhaust the shared source rate limit.
- [ ] Handle both pre-header JSON errors (respecting `Retry-After` on `429`) and mid-stream read errors.
- [ ] Keep `input` within `4096` chars (or your configured `TTS_MAX_INPUT_CHARS`) and total JSON body under `16 KB`.
- [ ] Abort the `fetch` request if the user stops playback — aborting cancels the upstream Gemini stream and frees the TTS slot immediately.
- [ ] Note that TTS uses its own concurrency pool (`TTS_MAX_CONCURRENT_JOBS`, default `4`), so chat traffic and TTS traffic never block each other.
