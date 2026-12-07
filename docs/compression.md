# Transport compression

Lossless outbound request-body compression (`packages/ai/src/utils/request-compression.ts`), distinct from conversation compaction: reduces upload bytes without altering prompts, token counts, context budgets, or cache prefixes.

## Endpoint support boundaries

Compression is gated by exact canonical destination URL, never inferred from provider names or custom `baseUrl` proxies:

| Destination | Encoding | Rules |
| --- | --- | --- |
| Anthropic Messages (`https://api.anthropic.com/v1/messages`) | `gzip` (level 1) | Serialized JSON POST bodies `>= 1 KiB` when compressed output is smaller (API key, OAuth, and header/federation auth; skips injected SDK clients). Set `Content-Encoding: identity` to opt out, and removes stale `Content-Length` on encode. Never auto-retries rejected POSTs. |
| OpenAI Codex SSE (`https://chatgpt.com/backend-api/codex/responses`) | `zstd` | Restricted to the canonical Codex SSE endpoint; WebSocket frames and custom `baseUrl` targets stay uncompressed. |
| OpenAI Responses (`https://api.openai.com/v1/responses`) | **None** | Deliberately uncompressed: a 2026-11-13 byte-for-byte repro returned `400 Bad Request` on valid zstd-compressed JSON that succeeded (`200`) uncompressed. |
| Vertex, Bedrock, Gemini Developer API, Azure, MCP, Env, HTTP responses | **None** (native transport) | No verified request-compression contract (overriding GenAI `HttpOptions.fetch` on Vertex would also drop its no-timeout dispatcher). HTTP/catalog/MCP responses already use Undici's native decompression and ETags. |

## Verification

```sh
./test.sh -- node node_modules/vitest/dist/cli.js --run --root packages/ai \
  test/anthropic-request-compression.test.ts test/openai-codex-stream.test.ts
```
