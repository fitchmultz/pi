# Compaction Reference

This reference describes automatic compaction, branch summarization, persisted entries, and extension hooks. For the user workflow, see [Sessions and Context](sessions.md#manage-conversation-context).

**Source files** ([pi](https://github.com/earendil-works/pi)):
- [`packages/coding-agent/src/core/compaction/compaction.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) - Auto-compaction logic
- [`packages/coding-agent/src/core/compaction/branch-summarization.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) - Branch summarization
- [`packages/coding-agent/src/core/compaction/utils.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/utils.ts) - Shared utilities (file tracking, serialization)
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts) - Entry types (`CompactionEntry`, `BranchSummaryEntry`)
- [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts) - Extension event types

For TypeScript definitions in your project, inspect `node_modules/@earendil-works/pi-coding-agent/dist/`.

## Overview

Pi has two summarization mechanisms:

| Mechanism | Trigger | Purpose |
|-----------|---------|---------|
| Compaction | Context exceeds threshold, or `/compact` | Summarize old messages to free up context |
| Branch summarization | `/tree` navigation | Preserve context when switching branches |

Both use closely related structured formats and track file operations cumulatively. Summarization requests disable prompt-cache writes because these one-off prompts are unlikely to be reused.

## Compaction

### When It Triggers

Auto-compaction triggers when:

```
contextTokens > contextWindow - reserveTokens
```

By default, `reserveTokens` is 16384 tokens (configurable in `~/.pi/agent/settings.json` or `<project-dir>/.pi/settings.json`). It only decides when compaction starts. Summary requests use the model's output limit, reduced when needed so input and output fit the context window.

During a multi-turn agent run, Pi checks the canonical projected context after tools finish and their results are appended, before starting the next assistant response. If the threshold is crossed, Pi compacts during `prepareNextTurn`. A request can also need compaction after selecting a physical model or accounting for pending attachments. With `steeringMode: "all"`, steering queued during either compaction reaches the next request, after any already-selected input. With `"one-at-a-time"`, later steering waits if input already has that turn's slot. Pi skips the between-turn check when the completed tool batch terminates the run and no queued message requires another response. Pi also checks before a new user prompt and performs final-attempt overflow recovery after the low-level run ends.

A provider context-overflow error or an early final `stopReason: "length"` can select one compact-and-retry recovery attempt. Length responses with tool calls retain their synthetic failed tool results and follow the ordinary tool/queue scheduler rather than forcing the run to end.

You can also trigger manually with `/compact [instructions]`, where optional instructions focus the summary.

### How It Works

1. **Find cut point**: Walk backwards through the finalized session projection, accumulating token estimates until `keepRecentTokens` (default 20k, configurable in `~/.pi/agent/settings.json` or `<project-dir>/.pi/settings.json`) is reached
2. **Extract messages**: Collect projected messages from the previous kept boundary (or session start) up to the cut point
3. **Generate summary**: Call LLM to summarize with structured format, passing the previous summary as iterative context when present
4. **Append entry**: Save `CompactionEntry` with summary and `firstKeptEntryId`
5. **Rebuilds context**: Session rebuilds the context for the next request, using summary + messages from `firstKeptEntryId` onwards

```
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┘
                └────────┬───────┘ └──────────────┬──────────────┘
               messagesToSummarize            kept messages
                                   ↑
                          firstKeptEntryId (entry 4)

After compaction (new entry appended):

  entry:  0     1     2     3      4     5     6      7      8     9     10
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┴─────┘
               └──────────┬──────┘ └──────────────────────┬───────────────────┘
                 not sent to LLM                    sent to LLM
                                                         ↑
                                              starts from firstKeptEntryId

What the LLM sees:

  ┌────────┬─────────┬─────┬─────┬──────┬──────┬─────┬──────┐
  │ system │ summary │ usr │ ass │ tool │ tool │ ass │ tool │
  └────────┴─────────┴─────┴─────┴──────┴──────┴─────┴──────┘
       ↑         ↑      └─────────────────┬────────────────┘
    prompt   from cmp          messages from firstKeptEntryId
```

The leading system message keeps the tool list that the first system message of the context declared before the compaction. When tools changed since then, for example because `tool_search` loaded some, a second system message with those changes follows it, before the summary. Providers cache a request from its tool list onward, so the first request after a compaction can read that list and the prompt from the cache. When `tool_search` is active, compaction and context rollover drop deferred or codemode tools loaded after the initial tool list that were not called in the previous window and are not referenced in the retained post-compaction tail (and retain-none resets such as `new_context` drop all search-loaded tools), omitting them from `toolUpdate` on standard compactions or recording post-summary `toolsRemoved` in `toolUpdate` when a provider summary block keeps the summarized tool state intact. Their schemas stop accumulating across windows and can be loaded again via `tool_search` when needed. See [CompactionEntry](session-format.md#compactionentry).

On repeated compactions, the summarized span starts at the previous compaction's kept boundary (`firstKeptEntryId`), not at the compaction entry itself, falling back to the entry after the previous compaction if that kept entry cannot be found in the path. A retain-none compaction records its own ID as `firstKeptEntryId`; repeated compaction starts after that entry. This preserves messages that survived the earlier compaction by including them in the next summarization pass as well. Pi also recalculates `tokensBefore` from the rebuilt, context-edited session projection before writing the new `CompactionEntry`, so the token count reflects the actual pre-compaction context being replaced. Omitted raw entries remain stored but do not affect cut selection, summaries, checkpoints, or token estimates.

### Overflow and Length Recovery Ordering

Recovery preserves the existing lifecycle and queue order. The completed attempt remains visible to `turn_end` and `agent_end`; post-run recovery then repairs persisted model context before a fresh retry:

```text
persist final assistant response
→ extension/public turn_end
→ extension/public agent_end
→ append context_edit omissions for the selected attempt
→ for overflow/length: run session_before_compact and append compaction on success
→ start the retry as a fresh run
```

If recovery compaction fails or is cancelled, Pi keeps the omission edits, appends no compaction, and schedules no internal retry. Existing queued work remains governed by ordinary steering and follow-up rules. `agent_before_settle` sees the repaired projection after recovery processing. Raw transcript history, exports, billing totals, and history-search extensions can still inspect the omitted attempt.

### Split user-message spans

A user-message span starts with a user message and includes all turns until the next user message. Normally, compaction cuts at user-message boundaries.

When one user-message span exceeds `keepRecentTokens`, the cut point lands within that span at an assistant message. This is a split user-message span:

```
Split user-message span (one span exceeds budget):

  entry:  0     1     2      3     4      5      6     7      8
        ┌─────┬─────┬─────┬──────┬─────┬──────┬──────┬─────┬──────┐
        │ hdr │ usr │ ass │ tool │ ass │ tool │ tool │ ass │ tool │
        └─────┴─────┴─────┴──────┴─────┴──────┴──────┴─────┴──────┘
                ↑                                     ↑
         turnStartIndex = 1                  firstKeptEntryId = 7
                │                                     │
                └──── turnPrefixMessages (1-6) ───────┘
                                                      └── kept (7-8)

  isSplitTurn = true
  messagesToSummarize = []  (no earlier user-message spans)
  turnPrefixMessages = [usr, ass, tool, ass, tool, tool]
```

For split user-message spans, Pi generates two summaries and merges them:
1. **History summary**: Previous context (if any)
2. **User-message-span prefix summary**: The early part of the split user-message span

### Cut Point Rules

Valid cut points are:
- User messages
- Assistant messages
- BashExecution messages
- Custom messages (custom_message, branch_summary)

Never cut at tool results (they must stay with their tool call).

Preparation advances the kept boundary into a context-invisible suffix only when that suffix contains an omitted assistant attempt and no unomitted context-producing entries. Recovery `context_edit` omissions satisfy this rule; intrinsically context-invisible metadata may coexist with them. Metadata alone and newly appended custom messages do not move the cut. A replacement edit affecting the candidate input or summarized prefix also blocks advancement because the omitted assistant answered the pre-edit input; replacements of suffix entries that are ultimately omitted remain safe. This allows an over-budget recovered input to be summarized while retaining the edits that keep the abandoned attempt omitted, without making bookkeeping change whether new model input is preserved verbatim.

### CompactionEntry Structure

Defined in [`session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface CompactionEntry<T = unknown> {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
  providerSummary?: CompactionProviderSummary; // see "Provider summary block"
}

// Default compaction uses this for details (from compaction.ts):
interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Extensions can store any JSON-serializable data in `details`. The default compaction tracks file operations, but custom extension implementations can use their own structure. Generated and extension-provided summaries store their LLM `usage` when available so session totals include summarization work.

See [`prepareCompaction()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) and [`compact()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) for the implementation. For direct programmatic summarization, `generateSummary()` returns the summary text and `generateSummaryWithUsage()` returns `{ text, usage }`.

## Branch Summarization

### When It Triggers

When you use `/tree` to navigate to a different branch, Pi offers to summarize the work you're leaving. This injects context from the left branch into the new branch.

### How It Works

1. **Find common ancestor**: Deepest node shared by old and new positions
2. **Collect entries**: Walk from old leaf back to common ancestor
3. **Prepare with budget**: Include messages up to token budget (newest first)
4. **Generate summary**: Call LLM with structured format
5. **Append entry**: Save `BranchSummaryEntry` at navigation point

```
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D
    A ───┤
         └─ E ─ F ─ [summary of B,C,D] (new leaf)
```

### Cumulative File Tracking

Default compaction and branch summarization track files cumulatively. Both extract file operations from tool calls in the messages being summarized. Compaction also carries file lists from the previous Pi-generated compaction. Branch summarization carries file lists from Pi-generated branch summaries in the entries it summarizes.

File tracking therefore accumulates across default compactions and nested default branch summaries. Pi does not automatically carry file lists from extension-generated summaries whose `fromHook` field is `true`; extensions manage their own `details` format.

### BranchSummaryEntry Structure

Defined in [`session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface BranchSummaryEntry<T = unknown> {
  type: "branch_summary";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  fromId: string;      // Entry we navigated from
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default branch summarization uses this for details (from branch-summarization.ts):
interface BranchSummaryDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Same as compaction, extensions can store custom data in `details`.

See [`collectEntriesForBranchSummary()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), [`prepareBranchEntries()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), and [`generateBranchSummary()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) for the implementation.

## Summary Format

Both formats include Goal, Constraints & Preferences, Progress, Key Decisions, and Next Steps. Compaction summaries also include Critical Context. Branch summaries stop after Next Steps. Pi appends file lists to either format when relevant.

Compaction summaries use this format:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [Data needed to continue]

<read-files>
path/to/file1.ts
path/to/file2.ts
</read-files>

<modified-files>
path/to/changed.ts
</modified-files>
```

### Message Serialization

Before summarization, messages are serialized to text via [`serializeConversation()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/utils.ts):

```
[User]: What they said
[Assistant]: Response text
[Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
[Tool result]: Output from tool
```

This prevents the model from treating it as a conversation to continue.

Thinking blocks are omitted. Providers return summaries of the real reasoning, and replayed thinking is often not part of the model's live context, so including it could make the summarization request larger than the context it summarizes.

Tool results are truncated to 2000 characters during serialization. Content beyond that limit is replaced with a marker indicating how many characters were truncated. This keeps summarization requests within reasonable token budgets, since tool results (especially from `read` and `bash`) are typically the largest contributors to context size.

## Custom Summarization via Extensions

Extensions can intercept and customize both compaction and branch summarization. See [`extensions/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts) for event type definitions.

### session_before_compact

Fired before auto-compaction or `/compact`. Can cancel or provide custom summary. See `SessionBeforeCompactEvent` and `CompactionPreparation` in the types file.

```typescript
pi.on("session_before_compact", async (event, ctx) => {
  const { preparation, branchEntries, customInstructions, reason, willRetry, signal } = event;

  // preparation.messagesToSummarize - messages to summarize
  // preparation.turnPrefixMessages - user-message-span prefix (if isSplitTurn)
  // preparation.previousSummary - previous compaction summary
  // preparation.fileOps - extracted file operations
  // preparation.tokensBefore - context tokens before compaction
  // preparation.firstKeptEntryId - where kept messages start
  // preparation.settings - effective settings after applying model overrides

  // branchEntries - all entries on current branch (for custom state)
  // reason - "manual" (/compact), "threshold", or "overflow"
  // willRetry - whether the aborted turn is retried after compaction (overflow recovery)
  // signal - AbortSignal (pass to LLM calls)

  // Cancel:
  return { cancel: true };

  // Custom summary:
  return {
    compaction: {
      summary: "Your summary...",
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      // usage: summaryResponse.usage, // Optional; included in session totals
      details: { /* custom data */ },
      // providerSummary: { instructions: "..." }, // Optional; see "Provider summary block"
    }
  };
});
```

#### Provider summary block

Claude models with preserved thinking and OpenAI GPT-6+ models with encrypted reasoning check the conversation that produced each block. A prompt cache hit does not prove that the provider accepted the reasoning. Pi keeps original replies in the session file and asks the provider to summarize while the original context is still available.

`getProviderSummaryScope(model)` from `@earendil-works/pi-ai` tells extensions which messages the provider summarizes:

- **OpenAI Responses (`"window"`).** Replaying recent reasoning under a changed prefix can cause `prefix_mismatch`. Pi sends the [whole active window](https://developers.openai.com/api/docs/guides/compaction), including the recent reasoning, to the compactor. On replay, Pi sends the retained messages, tool calls and results first, then the encrypted block, then the extension's recovery summary. The block is a lossy summary. Pi omits the covered reasoning items from replay and token estimates, but sends new reasoning normally.
- **Anthropic Messages (`"prefix"`).** Pi summarizes only the request before the first kept reply. The block goes first, followed by the kept replies with their original thinking. Claude requires the kept turns to follow the summarized request [without inserting a message between them](https://platform.claude.com/docs/en/build-with-claude/compaction-thinking-blocks).
- **Unsupported routes** return `undefined`.

An extension asks Pi for a summary block by adding `providerSummary` to the compaction it returns:

```typescript
return {
  compaction: {
    summary: "Your summary...",
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    providerSummary: {
      // Optional. Replaces the API's own summarization prompt.
      instructions: "State the task in one sentence. Do not name a next step.",
    },
  },
};
```

Without `providerSummary`, nothing changes. With it, Pi does this before it stores the compaction entry:

1. Pi sends the selected messages to the session's current model with the session's credentials and route, adding `instructions` where supported. The provider may read matching input from its prompt cache. The model answers with the block instead of a reply. The compaction waits for this request with `maxRetries: 0` (at most 30 seconds for Anthropic's one-line summary, or 120 seconds for OpenAI Responses full-context `compaction_trigger`).
2. Pi stores the entry. `summary`, `firstKeptEntryId`, `tokensBefore` and `details` are stored as returned. `providerSummary` on the entry holds the block and the record of the request. The request's usage is added to the entry's `usage`, so session totals include it.
3. Requests to the same provider, API and model replay the block at the position determined by its scope. System messages among the kept entries stay in place. Entries after the compaction follow `summary`.

The leading system message is the one that led the context before the compaction, stored unchanged. Every compaction keeps its tool list (see [How It Works](#how-it-works)). An entry with a block also keeps its prompt, where an entry without a block stores the prompt as it is at the compaction: a changed prompt or tool list also invalidates the kept reasoning. The summarized messages can have changed the tools and the prompt:

- **Tools.** On Anthropic, the block restores the tools that the summarized messages added and removed, for the model that made it, so the summarized-tool-changes system message is not sent to that model again. On OpenAI Responses, `{ type: "compaction_trigger" }` produces an encrypted `compaction` item that does not carry earlier `additional_tools` declarations, so Pi sends the tool changes from before the retained range immediately after the leading system message. In both cases Pi stores the same changes on the entry (`providerSummary.toolsAdded`, `providerSummary.toolsRemoved`) and puts them in a system message directly after the leading one. Tool changes among the kept entries stay where they are. When compaction prunes idle `tool_search`-loaded tools, `toolUpdate` records their `toolsRemoved` after `compactionSummary` so the prefix before the summary stays unchanged while the pruned loadout is durable immediately across resume and `/tree`; otherwise `toolUpdate` is absent.
- **Prompt sections.** The block does not restore them. Pi states the changed sections again in a system message before the next model request, after the kept entries.

In messages, the context of such an entry is:

```
[system message + providerSummary] [system message: prefix tool changes] [kept entries] [window boundary, if any] [compactionSummary] [toolUpdate (pruned removals, if any)] [later entries]
```

`providerSummary` on the leading system message is `{ provider, api, model, block, timestamp }` (plus optional `scope`, `cacheIdentity` for routing providers and `outputTokens` from the block request's output usage). `timestamp` is the time of the compaction, in milliseconds. The kept replies reported their usage before that time, for the conversation the block replaced. Token estimates therefore do not take the usage of a kept reply as the size of this context: until the first reply after the compaction they count the messages by size plus `outputTokens`.

Only the model that made a block can read it, and only below the leading system message it was made under. In these requests the block's summary text takes its place, as a user message before the first kept message (`Summary of the earlier conversation:` and the text), and the kept reasoning is not kept valid:

- a request to another provider, API or model, for example after a model switch
- a request whose conversation a `context` handler changed
- a request with a system prompt that a `before_agent_start` handler replaced

A window summary can keep a tail starting with a user message or keep no messages at all. Its request uses the last completed reply's thinking level, service tier and persistent mode when applicable. A prefix summary requires a completed assistant reply as the first kept message and at least one non-system message before it. Both scopes require a leading system message and a nonempty conversation to summarize.

Use `supportsProviderSummary(model)` from `@earendil-works/pi-ai` to check the exact model and route. Both API families require `compat.supportsMidConvoEffort` and `compat.supportsMidConvoSystemMessages`:

- Anthropic Messages (`anthropic-messages`) also requires `compat.supportsMidConvoToolChanges`. Supported Claude models are available through `anthropic`, `cloudflare-ai-gateway` and `github-copilot`.
- OpenAI Responses (`openai-responses`, `openai-codex-responses`, `azure-openai-responses`) also requires `compat.supportsAdditionalTools`. Supported GPT-6 models are available through `openai`, `openai-codex`, `cloudflare-ai-gateway` and `github-copilot`. Responses ignores `instructions` and returns an opaque encrypted `compaction` item. Sign in with ChatGPT on `openai` rejects `compaction_trigger` and records `reason: "error: ..."`.

Pi never cancels the compaction and never runs its own summarizer because of `providerSummary`. In each of these cases it stores the entry without a block, and the compaction behaves as without the opt-in:

| `providerSummary.reason` on the entry | Cause |
|---|---|
| `overflow` | The compaction's `reason` is `"overflow"`. The context does not fit the model, so the request would fail too. No request is sent. |
| `model` | The session uses an unsupported model or a virtual model. No request is sent. |
| `prompt` | A `before_agent_start` handler replaced the system prompt of this run. The block could not be sent later. No request is sent. |
| `cut` | No leading system message, nothing to summarize, or a prefix cut without a completed first reply. No request is sent. |
| `aborted` | The user cancelled (Esc) while the request ran. Esc at that point stops only the request; the compaction is stored. |
| `timeout` | The request exceeded the provider summary time limit (30 seconds on Anthropic; 120 seconds on OpenAI Responses). |
| `error: <message>` | The request failed, for example `prompt is too long` when the messages do not fit the model. |
| `stop: <stop reason>` | The API answered without a block, for example `stop: refusal` when it rejects the `instructions`, or `stop: max_tokens`. `stop: compaction` means that the API failed to write the summary and returned a block without content. |

```typescript
interface CompactionProviderSummary {
  provider: string;    // provider, API and model of the request
  api: string;
  model: string;
  block?: JsonObject;  // the signed block as returned; absent when none was made
  scope?: "prefix" | "window"; // absent on older blocks, which replay as prefix blocks
  cacheIdentity?: string; // optional opaque account/credential identity set by a routing provider
  reason?: string;     // why there is no block; absent when block is present
  toolsAdded?: Tool[];            // with a block: tools added in the removed prefix
  toolsRemoved?: ToolReference[]; // with a block: tools removed in that prefix
  seconds: number;     // duration of the request; 0 when none was sent
  usage?: Usage;       // usage of the request; also included in the entry's usage
}
```

A compaction entry in a `turn_end` result accepts the same `providerSummary` field (see [turn_end](extensions.md#turn_start--turn_end)).

The session file records whether a block was made and whether it kept the reasoning:

- The compaction entry: `providerSummary` as above, on every compaction that asked for a block.
- Each assistant message from an Anthropic Messages model whose request carried reasoning blocks: a diagnostic `{ type: "anthropic_thinking_blocks", details: { sent, dropped } }` in `message.diagnostics`. `sent` counts the reasoning blocks in the request body, `dropped` the ones the API reported as dropped. After a compaction, `dropped: 0` with `sent` above 0 on the next reply means the kept reasoning stayed valid. In interactive mode, the [thinking-drop notice](settings.md#model-and-thinking) announces kept reasoning that Anthropic drops after a compaction with a block. On the direct Anthropic route Pi sends message threads when the context has no block: such a request body holds only the new messages, so the diagnostic is absent on most replies and appears on the first request after a compaction, which is sent in full.

In a `context_with_system` handler, leave every message before the `compactionSummary` message as it is when the first message carries `providerSummary`. Do not change the leading system message, do not put a message between it and the kept entries, and do not change, remove or reorder the kept messages. Keep the empty system message marked `providerSummaryBoundary: true` immediately before `compactionSummary` for window blocks. Without it, Responses falls back to prefix replay. State for the model belongs after the `compactionSummary` message.

#### Converting Messages to Text

To generate a summary with your own model, convert messages to text using `serializeConversation`:

```typescript
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

pi.on("session_before_compact", async (event, ctx) => {
  const { preparation } = event;
  
  // Convert AgentMessage[] to Message[], then serialize to text
  const conversationText = serializeConversation(
    convertToLlm(preparation.messagesToSummarize)
  );
  // Returns:
  // [User]: message text
  // [Assistant]: response text
  // [Assistant tool calls]: read(path="..."); bash(command="...")
  // [Tool result]: output text

  // Now send to your model for summarization
  const { summary, usage } = await myModel.summarize(conversationText);
  
  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage,
    }
  };
});
```

See [custom-compaction.ts](../examples/extensions/custom-compaction.ts) for a complete example using a different model.

### session_compact_failed

Fired when manual or automatic compaction fails or is aborted. This is useful for telemetry extensions that need to pair `session_before_compact` attempts with terminal outcomes.

```typescript
pi.on("session_compact_failed", async (event, ctx) => {
  const { reason, errorMessage, aborted, willRetry, fromExtension } = event;
  // reason - "manual" (/compact), "threshold", or "overflow"
  // errorMessage - present for non-abort failures
  // aborted - true for canceled/aborted compactions
  // willRetry - whether the aborted turn would have retried after compaction
  // fromExtension - whether extension-provided compaction content was being used
});
```

### session_before_tree

Fired before `/tree` navigation. Always fires regardless of whether user chose to summarize. Can cancel navigation or provide custom summary.

```typescript
pi.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - where we're navigating to
  // preparation.oldLeafId - current position (being abandoned)
  // preparation.commonAncestorId - shared ancestor
  // preparation.entriesToSummarize - entries that would be summarized
  // preparation.userWantsSummary - whether user chose to summarize

  // Cancel navigation entirely:
  return { cancel: true };

  // Provide custom summary (only used if userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        // usage: summaryResponse.usage, // Optional; included in session totals
        details: { /* custom data */ },
      }
    };
  }
});
```

See `SessionBeforeTreeEvent` and `TreePreparation` in the types file.

## Settings

Configure compaction in `~/.pi/agent/settings.json` or `<project-dir>/.pi/settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable auto-compaction |
| `reserveTokens` | `16384` | Free context tokens below which auto-compaction starts |
| `keepRecentTokens` | `20000` | Recent tokens to keep (not summarized) |

Disable auto-compaction with `"enabled": false`. You can still compact manually with `/compact`.

### Per-model overrides

Use `compaction.modelOverrides` to tune token budgets for different models:

```json
{
  "compaction": {
    "reserveTokens": 16384,
    "keepRecentTokens": 20000,
    "modelOverrides": {
      "some-provider/big-model": {
        "reserveTokens": 400000
      }
    }
  }
}
```

For a model with a 1M context window, this override triggers compaction above 600K tokens and keeps the ordinary 20000 recent tokens. Other models retain the ordinary 16384-token reserve.

Keys are exact, case-sensitive `provider/modelId` values, including any slashes within the model ID. Each `reserveTokens` and `keepRecentTokens` value falls back independently from the model override to the ordinary setting to the built-in default. Values must be non-negative safe integers. Invalid values in the matching model override produce an error when read; only omitted fields fall back to the ordinary setting. Model override entries must be objects. Invalid ordinary token settings produce an error when read, even if the active model has a valid override. Only omitted ordinary values use built-in defaults. `enabled` remains global, not model-specific.

These resolved values are used for manual compaction, all automatic threshold checks, overflow recovery, and extension-visible `preparation.settings`. Model switches affect subsequent checks and compactions without changing ordinary settings. Compaction already in progress uses the model and settings captured for that operation. Branch summarization settings are unaffected.

Overrides work in both global and project settings. The files merge recursively before lookup, so a global model-specific value beats a project-wide fallback; a project must override that model entry to change it. See [Settings](settings.md#per-model-compaction-overrides) for details.
