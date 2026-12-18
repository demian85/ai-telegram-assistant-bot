# Memory module

Builds conversation context from raw Redis history and daily/weekly/monthly summaries.

## Where to look

| Change                                | File                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| Context window and summary thresholds | `memory-manager.ts`                                                                          |
| Daily model summarization             | `summarizer.ts`                                                                              |
| Sorted-set summary persistence        | `summary-store.ts`                                                                           |
| Defaults and data types               | `types.ts`                                                                                   |
| Raw message persistence               | `../redis/conversation-store.ts`                                                             |
| Behavioral coverage                   | `test/summary-store.test.ts`, `test/agent-memory.test.ts`, `test/conversation-store.test.ts` |

## Contracts

- `MemoryManager.addMessage()` awaits raw persistence. User messages trigger summary checks. Assistant writes do not trigger summarization. If the assistant crosses the five-message threshold, the next incoming message checks summaries.
- Private chats await summary checks with the invocation signal. Group checks run in the background with an independent 75-second deadline. `GroupSummaries` coalesces overlapping checks per group and cancels them on `/clear`. Cancellation must prevent late summary writes and unavailable-summary fallbacks.
- The context window returns 15 raw messages by default plus up to 7 daily, 4 weekly, and 3 monthly summaries. `types.ts` supplies the raw-buffer and 1/7/30-day interval defaults; `MemoryManager` merges constructor overrides, passed through `AgentService.memoryConfig`. Summary-count limits remain fixed in `getContextWindow()`.
- Daily summaries require at least five messages in the period and call `Summarizer`. Weekly summaries require three daily summaries; monthly summaries require two weekly summaries. Weekly/monthly text is aggregated and truncated from existing summaries, without another model call.
- `MemoryManager` and `Summarizer` require the configured summarizer system template. It supports `{{level}}`, `{{period}}`, `{{startTime}}`, `{{endTime}}`, and `{{messageCount}}`; UTC timestamps and non-system message counts are supplied at invocation. The rendered instructions are a system message and the literal transcript is a separate user message. There is no internal prompt fallback.
- The caller supplies a normalized private/group scope as `chatId`; raw messages use `conversation:<scope>` and summaries use `memory:summary:<scope>:<level>`.
- `ConversationStore.getHistory()` reads the Redis list, skips malformed JSON, sorts by timestamp, then applies the requested limit. Raw history is not pruned by this module.
- `MemoryManager.clearHistory()` deletes both raw conversation history and all summary levels for only the supplied scope. Keep this paired behavior when changing `/clear`.

## Storage details

- `SummaryStore` keeps each summary level in a Redis sorted set scored by `endTime`; recent summaries are returned in chronological order.
- If daily model summarization fails, `Summarizer` returns an unavailable-summary record that is still saved.

## Checks

- Run `npm test -- test/conversation-store.test.ts test/summary-store.test.ts test/agent-memory.test.ts` for storage, context, or clear behavior.
- The in-memory Redis fake in `test/test-helpers.ts` does not enforce TTL; use its list and sorted-set behavior for these tests.
