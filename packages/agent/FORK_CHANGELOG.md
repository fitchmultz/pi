# Fitch Pi changelog

## [Unreleased]

### Added

- Tools can run after their siblings with `executionMode: "after-batch"` and end the turn quietly with `silent: true` when every call in the batch succeeds.
- `Agent.steer()` can redirect a GPT-6 response in progress on supported WebSockets. `submittedSteering` distinguishes sent input from editable queued messages.
- `Agent.prompt()` and tool results accept documents alongside other attachments.
- `Agent.prompt()` and tool results accept video. `resolveNativeTool` lets hosts handle provider-native calls separately from declared tools.
- `Agent.prompt()` accepts audio alongside images in attachment order, and tools can return audio blocks.
- `Agent.clearQueuedUserMessages()` removes user messages from both queues without discarding queued custom messages.
- `finishTurn` can check which single-text tool results reached the stream unchanged. `removeFollowUp()` withdraws one queued message by identity without clearing other work.
- Added per-agent persistent reasoning and one-shot deadline renewal. Fixed thinking resumes at its saved level when persistent mode ends.

### Changed

- Steering defaults to sending all queued messages in order at the next steering boundary. Follow-ups still default to one at a time.
- Reuse normalized tool definitions during native agent-loop comparisons.

### Fixed

- Stop skips the next request and returns any selected steering or follow-ups not yet in the transcript to the front of their queues.
- A selected follow-up uses the same `"one-at-a-time"` input slot at startup as it does between turns.
- In `"all"` steering mode, late steering joins the next request after any input already selected, including during automatic compaction or startup of a queued continuation.
- A refused live correction stays editable without blocking the next steering wakeup.
- Preserved in-flight steering, persistent deadline renewal, and native tool execution hooks across `ProxyAgent` adapters and `agentLoopContinue()` calls, and stopped executing trailing tool calls after a live WebSocket steering submission redirects the turn.
- `Agent.reset()` now drops queued deadline renewals without disabling persistent mode. `preparePersistentRequest` can decline a queued renewal with `renewPersistentDeadline: false`.
- Fixed `agentLoop()` and `agentLoopContinue()` streams never ending, and leaving an unhandled rejection, when the run throws, for example from `prepareRequest`. The stream now ends with an error assistant message (`aborted` after cancellation), `turn_end` and `agent_end`, and `result()` keeps the messages accepted before the failure.
- Proxy streams stop at the first terminal event. Late cancellation or malformed trailing data can no longer change a completed reply.
