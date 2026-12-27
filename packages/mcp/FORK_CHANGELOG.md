# Fitch Pi changelog

## [Unreleased]

### Added

- Embedded `video/*` resources now reach the model as video instead of text placeholders.
- `toLlmContent()` and `toMcpModelContent()` now pass through audio blocks and embedded audio resources instead of replacing them with text.
- `McpClient.listToolsWithMetadata()` returns the catalog with its `ttlMs` and `cacheScope`. `onToolsListed` also reports refreshes triggered by mismatched tool headers (PIF-456).

### Changed

- Every `McpClient.close()` call, including one from an `onClose` listener, now settles when the transport has finished closing, and rejects if closing it failed. Before, only the first call waited for the transport.

### Fixed

- Fixed `createMcpResultSchema()` hoisting root `$id` and preserving nested subschema `$id` resource boundaries when relocating `$ref`/`$dynamicRef`, form-urlencoded `client_id` and `client_secret` in `client_secret_basic` per RFC 6749 §2.3.1, and validated `registration_endpoint` through `secureEndpoint()` in `registerClient()`.
- Fixed `McpClient.connect()` reporting success after the connection closed during initialization. It now rejects with `McpConnectionClosedError`, keeps the client closed, and notifies close listeners only once.
