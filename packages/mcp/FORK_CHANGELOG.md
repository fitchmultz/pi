# Fitch Pi changelog

## [Unreleased]

### Added

- Embedded `video/*` resources now reach the model as video instead of text placeholders.
- `toLlmContent()` and `toMcpModelContent()` now pass through audio blocks and embedded audio resources instead of replacing them with text.
- `McpClient.listToolsWithMetadata()` returns the catalog with its `ttlMs` and `cacheScope`. `onToolsListed` also reports refreshes triggered by mismatched tool headers (PIF-456).

### Changed

- Every `McpClient.close()` call, including one from an `onClose` listener, now settles when the transport has finished closing, and rejects if closing it failed. Before, only the first call waited for the transport.
- `McpPipe.write()` and `McpPipe.closeStdin()` now accept `void | Promise<void>`. `PipeTransport.send()` awaits `pipe.write()` so pipe backpressure and write failures propagate to callers, while `PipeTransport.close()` still enforces the exit kill timeout even if closing stdin blocks or fails.

### Fixed

- Fixed `createMcpResultSchema()` hoisting root `$id` and preserving nested subschema `$id` resource boundaries when relocating `$ref`/`$dynamicRef`, form-urlencoded `client_id` and `client_secret` in `client_secret_basic` per RFC 6749 §2.3.1, and validated `registration_endpoint` through `secureEndpoint()` in `registerClient()`.
- Fixed `McpClient.connect()` reporting success after the connection closed during initialization. It now rejects with `McpConnectionClosedError`, keeps the client closed, and notifies close listeners only once.
- Legacy HTTP response streams now stop on request cancellation or timeout, stop retrying after a 405, and count only valid JSON-RPC messages as progress.
- OAuth discovery stops on cancellation or timeout, failed code exchanges keep existing credentials, and a failed state write no longer blocks later writes.
- Stdio and pipe transports discard oversized stdout lines through their newline, capture a bounded stderr tail without copying earlier chunks on every write, and wait for teardown on every `close()` call.
- MCP clients reject already-cancelled subscriptions, drop late requests and replies after closure, and use the tool call's timeout when refreshing tool headers.
- Embedded image resources are recognized even when their MIME type uses mixed case.
