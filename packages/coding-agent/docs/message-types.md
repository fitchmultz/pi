# Message Types

Pi uses `AgentMessage` values in SDK state, lifecycle events, RPC responses, and persisted session message entries. This page defines those shared messages and their content blocks.

Message timestamps are Unix timestamps in milliseconds. They are different from the ISO 8601 timestamps on [session entries](session-format.md#entry-base).

Source definitions:

- [`packages/ai/src/types.ts`](https://github.com/fitchmultz/pi/blob/main/packages/ai/src/types.ts) defines provider-facing messages and content blocks.
- [`packages/agent/src/types.ts`](https://github.com/fitchmultz/pi/blob/main/packages/agent/src/types.ts) defines the extensible `AgentMessage` union.
- [`packages/coding-agent/src/core/messages.ts`](https://github.com/fitchmultz/pi/blob/main/packages/coding-agent/src/core/messages.ts) adds coding-agent message roles.

## Content blocks

### TextContent

```typescript
interface TextContent {
  type: "text";
  text: string;
  textSignature?: string;
}
```

`textSignature` contains provider-specific message metadata. Treat it as opaque.

### ImageContent

```typescript
interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}
```

`data` is base64-encoded image data. `mimeType` identifies its media type, such as `image/png` or `image/jpeg`.

### AudioContent

```typescript
interface AudioContent {
  type: "audio";
  data: string;
  mimeType: string;
  durationSec?: number;
}
```

Use base64-encoded [audio](usage.md#ask-about-audio) bytes for `data` and a media type such as `audio/wav` for `mimeType`. When known, `durationSec` gives the recording length in seconds. Pi uses it to estimate context usage and to fit recordings within the OpenAI Responses and Codex audio limit, without converting the audio.

### VideoContent

```typescript
type VideoContent = { type: "video"; mimeType: string; options?: VideoOptions } & (
  | { data: string; source?: never }
  | { source: VideoSource; data?: never }
);

type VideoSource =
  | { kind: "file"; path: string; size: number; mtimeMs: number }
  | { kind: "uri"; uri: string }
  | { kind: "client"; videoId: string };

interface VideoOptions {
  startSec?: number;
  endSec?: number;
  fps?: number;
  resolution?: "low" | "high";
  layers?: ("frames" | "audio" | "transcript")[];
  processing?: "auto" | "static" | "agentic";
}
```

Use base64 `data` for inline clips. Pi records local videos as file references and resolves them for the selected model at request time. URI and client references are provider-specific. See [video input and options](usage.md#ask-about-video).

### DocumentAttachment

```typescript
type DocumentAttachment = {
  type: "document";
  filename: string;
  mimeType: string;
  options?: DocumentOptions;
} & (
  | { data: string; source?: never }
  | { source: DocumentSource; data?: never }
);

type DocumentSource =
  | { kind: "file"; path: string; size: number; mtimeMs: number }
  | { kind: "uri"; uri: string };

interface DocumentOptions {
  startPage?: number;
  endPage?: number;
}

type MediaContent = ImageContent | AudioContent | VideoContent | DocumentAttachment;
type InputContent = TextContent | MediaContent;
```

Use a filename such as `report.pdf` and base64 `data` for inline documents. Local files use a `source` reference instead. Only Gemini accepts remote document URIs. Omit `options` for the whole document. On [supported Gemini inputs](usage.md#ask-about-documents), page numbers start at 1 and include both endpoints.

### ThinkingContent

```typescript
interface ThinkingContent {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
}
```

Thinking signatures contain provider-specific replay data. Treat them as opaque. A redacted block can have no visible thinking text while retaining an encrypted payload in `thinkingSignature`.

### ToolCall

```typescript
interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: JsonObject;
  thoughtSignature?: string;
  namespace?: string;
  argumentsError?: string;
}
```

If the model's arguments are not a valid JSON object, `arguments` is `{}` and `argumentsError` explains why validation failed. `thoughtSignature` is provider-specific. `namespace` identifies an OpenAI Responses namespace for dynamically loaded or namespaced tools.

## Usage

Assistant messages always contain usage. Tool results can contain usage when the tool performed nested model work.

```typescript
interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  cacheWrite12h?: number;
  reasoning?: number;
  imageOutput?: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    totalFromProvider?: boolean;
  };
}
```

`output` already includes `reasoning` and `imageOutput`. `cacheWrite1h` and `cacheWrite12h` are subsets of `cacheWrite` with one-hour and twelve-hour retention. When `cost.totalFromProvider` is true, `cost.total` is the provider's billed amount. Otherwise it is a catalog estimate.

## Base messages

### SystemMessage

```typescript
interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  sectionAdditions?: Record<string, number[]>;
  hostedPersistentModels?: Pick<AssistantMessage, "provider" | "api" | "model">[];
  toolsAdded?: Tool[];
  toolsRemoved?: ToolReference[];
  providerSummary?: ProviderSummary;
  timestamp: number;
}
```

The leading system message declares the initial prompt and tools. Later system messages can append instructions, replace or remove named prompt sections, and add or remove tools. `sectionAdditions` lists the UTF-16 start offsets of inserted bullet lines within each replacement section. Replay the full `sections` in order to recover the current state. Only the leading message can carry a [provider summary block](compaction.md#provider-summary-block).

### MessageOrigin

```typescript
interface MessageOrigin {
  kind: "human" | "parent" | "agent" | "job" | "automation" | "extension" | "pi" | "client" | "unknown";
  name?: string;
}
```

Optional sender attribution recorded at ingress independently of message role, content, and queue. Saved messages and UI display keep the original body unchanged. Before model requests, Pi projects nonhuman origins onto a model-only copy with a compact wrapper such as `[agent:reviewer] ... [/agent]`, leaving genuine direct human input unprefixed (and disambiguating human text that itself looks like a complete nonhuman wrapper with `[human] ... [/human]`). Standalone wrapper text inside a message body never grants or overrides sender authority.

### UserMessage

```typescript
interface UserMessage {
  role: "user";
  content: string | InputContent[];
  origin?: MessageOrigin;
  timestamp: number;
}
```

### AssistantMessage

```typescript
interface AssistantMessage {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall)[];
  api: Api;
  provider: ProviderId;
  model: string;
  responseModel?: string;
  responseId?: string;
  cacheIdentity?: string;
  providerThinkingLevel?: string;
  thinkingLevel?: ModelThinkingLevel;
  serviceTier?: string;
  persistent?: boolean;
  persistentDeadline?: { deadline: string; reason: "activated" | "turn_start" | "updated" };
  openaiResponsesReplay?: OpenAIResponsesReplay;
  diagnostics?: AssistantMessageDiagnostic[];
  usage: Usage;
  stopReason: "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";
  deferred?: DeferredHandle;
  errorMessage?: string;
  recoveryDurationMs?: number;
  rawStopReason?: string;
  providerSummary?: ProviderSummary;
  googleInteractionsReplay?: GoogleInteractionsReplay;
  endTurn?: boolean;
  timestamp: number;
  durationMs?: number;
  streamTiming?: AssistantStreamTiming;
}
```

`responseModel` records the concrete model reported by the provider, when the provider reports one. It may equal the requested model. `serviceTier` records the effective provider tier when known. `recoveryDurationMs` is the time already spent recovering an error, credited against the retry delay. A response to a provider summary request carries the block in `providerSummary` and has no other content.

With `persistent: true`, `thinkingLevel` is the fixed fallback. `providerThinkingLevel` is `"persistent"` for hosted Responses or `"disabled"` for client-managed effort. `persistentDeadline` records a hosted UTC cutoff when the provider emits one; continuations need not repeat it. `hostedPersistentModels` on a compaction checkpoint preserves the window even when the deadline was summarized. Expiration has `stopReason: "length"` and `rawStopReason: "incomplete.reasoning_deadline_exceeded"`.

Preserve `openaiResponsesReplay`, `googleInteractionsReplay` and thinking signatures when replaying the original conversation. The OpenAI record holds native timing items, nonstandard message parts and original tool argument spelling needed to reproduce the signed prefix. The Google record holds opaque Interactions steps for stateless replay. Omit these provider fields and deadlines when constructing a separate, flattened conversation.

`cacheIdentity` is optional, non-secret, provider-scoped metadata identifying the credential or cache owner. Providers that know this identity keep it stable across responses and change it when the owner changes. It is not a request cache key. Cache notices compare two known identities to label an account transition. Missing identities remain unknown.

Cache notices also label known thinking-level changes. They compare native `providerThinkingLevel` values when both exist, otherwise recorded `thinkingLevel` values. These labels identify expected boundaries, not proven causes. A later miss with unchanged metadata remains a cache-miss estimate. Session statistics retain all reported usage and costs.

An `anthropic_input_transformations` diagnostic lists the thinking blocks that Anthropic dropped from the request, and an `openai_input_transformations` diagnostic lists the reasoning items that OpenAI removed (such as `prefix_mismatch` or `end_user_mismatch` on GPT-6.2+). [Settings](settings.md#model-and-thinking) describes when the transcript announces them. An `anthropic_thinking_blocks` diagnostic counts them: `details.sent` is the number of thinking blocks in the request body and `details.dropped` the number Anthropic dropped. It is present when either is above 0 and is a measurement, not a sign of a failed turn.

`"pending"` is used for a partial assistant message while it streams. The completed message in `message_end` has a terminal stop reason, and Pi does not persist `"pending"` assistant messages in session JSONL.

A `"deferred"` response has a `DeferredHandle` with the provider data needed to retrieve it:

```typescript
interface DeferredHandle {
  provider: string;
  modelId: string;
  api: string;
  id: string;
  expiresAt?: number;
  pollAfterMs?: number;
  data?: JsonValue;
}
```

#### Stream timing

`durationMs` measures the response from stream creation to its final message, even on error or with no output. A steered successor starts its own clock. Forwarding preserves the original measurements. Pi does not time messages that predate the stream.

`streamTiming` contains only local observations, never provider payloads or headers. Missing fields mean unobserved, not zero. Times are rounded monotonic milliseconds from the same start as `durationMs`, except for the two intervals noted below.

- `firstResponseMs`: first HTTP response seen by the adapter, including a failed attempt. A WebSocket start is not an HTTP response.
- `firstOutputMs`, `lastOutputMs`: first and last nonempty text, thinking or tool argument delta, or tool call start. `maxOutputGapMs` is the longest interval **between** such updates. Subtract `lastOutputMs` from `durationMs` to measure time after the last update.
- On Google Interactions and Codex Responses, `lastEventMs` includes parsed lifecycle and error events. `terminal` describes the last stream ending: `completed` (provider completion frame, even for incomplete or failed generation), `error` (explicit error or response failure), `eof` (ended without a terminal frame), or `interrupted` (read or decoding failed). Check `stopReason` for the actual outcome: recovery can succeed after a disconnect.
- `retryCount` counts retries after provider backoff. `retryDelayMs` is the total interval spent waiting, including interrupted waits. These cover Pi's shared provider retries and Codex backoff, not agent retries or route changes.

These observations include local processing time. They do not measure network latency in isolation or control retries, timeouts or replay.

### ToolResultMessage

```typescript
type ToolResultMessage<TDetails = JsonValue> = IsJsonCompatible<TDetails> extends true
  ? {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: InputContent[];
      details?: JsonRepresentation<TDetails>;
      usage?: Usage;
      nestedCalls?: NestedToolCalls;
      isError: boolean;
      timestamp: number;
      durationMs?: number;
    }
  : never;
```

`durationMs` measures tool execution time. `details` is tool-specific. Optional `usage` reports nested model work performed by the tool and contributes to full-session statistics, but it is not part of the main model-call usage. `nestedCalls` records bounded metadata about calls this tool made to other tools:

```typescript
interface NestedToolCalls {
  calls: NestedToolCallRecord[];
  complete: boolean;
}

interface NestedToolCallRecord {
  id: string;
  name: string;
  arguments?: JsonObject;
  argumentsBytes?: number;
  status: "ok" | "error" | "unfinished";
  durationMs?: number;
  exitCode?: number;
  cancelled?: boolean;
  error?: string;
}
```

For nested `bash` calls, `exitCode` is the integer `exit_code` from the final structured result after tool hooks, including `0`. An absent exit code is unknown, not success. Pi keeps at most 500 characters of error text and does not store nested result bodies.

New `error` records set `cancelled` to `true` if the nested call's signal was aborted when it failed, otherwise `false`. A shell timeout alone is not cancellation. Older errors may omit `cancelled`; `ok` and `unfinished` records omit it. Background completions use the same records in `details.nestedCalls`.

## Coding-agent messages

The coding-agent package extends `AgentMessage` with four roles.

### BashExecutionMessage

Created by direct shell commands, including the RPC [`bash`](rpc-commands.md#bash) command. It is not an LLM tool result.

```typescript
interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  fullOutputError?: string; // why the full output could not be saved, when truncated
  excludeFromContext?: boolean;
  timestamp: number;
}
```

Unless `excludeFromContext` is true, Pi converts this message to user-role text before the next model request.

### CustomMessage

Created when an extension sends a context message.

```typescript
interface CustomMessage<T = unknown> {
  role: "custom";
  customType: string;
  followUpKey?: string;
  content: string | InputContent[];
  display: boolean;
  details?: T;
  origin?: MessageOrigin;
  timestamp: number;
}
```

Pi converts its content to a user message for model requests. `display` controls terminal rendering; `details` is not sent to the model. `followUpKey` lets an extension acknowledge a queued follow-up at `turn_end`.

### BranchSummaryMessage

```typescript
interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string | null;
  timestamp: number;
}
```

Pi creates this context message from a persisted `branch_summary` entry.

### CompactionSummaryMessage

```typescript
interface CompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}
```

Pi creates this context message from a persisted `compaction` entry.

## AgentMessage union

In the coding agent, the union is equivalent to:

```typescript
type AgentMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | BashExecutionMessage
  | CustomMessage
  | BranchSummaryMessage
  | CompactionSummaryMessage;
```

At the lower-level agent package, `AgentMessage` is `Message | CustomAgentMessages[keyof CustomAgentMessages]`. Applications can add roles through TypeScript declaration merging, so consumers should tolerate unknown custom roles when they accept messages from an augmented host.
