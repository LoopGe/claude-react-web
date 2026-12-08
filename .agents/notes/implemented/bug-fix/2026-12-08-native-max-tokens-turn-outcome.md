# Agent Note: A max-tokens truncation is a turn outcome, not a silent success

Status: implemented

## Problem

On 2026-12-08 session `3192a9d1` (model `tongyi/deepseek-v4.1-flash` through the Mify gateway) ended a turn after the user asked for a three-sheet Feishu comparison. The transcript shows exactly what happened: seven API rounds, and the last one (durable seq 1722) settled `stop_reason: "max_tokens"` with `output_tokens: 16384` — exactly the request cap — and a single 32,551-character `thinking` block. The thinking was cut off mid-sentence, and the round carried no text and no tool call.

`runTurn` then took its ordinary "no tool calls → the model finished answering" branch. `finalText` was `''`, so the turn settled as `result { subtype: 'success', result: '', is_error: false, terminal_reason: 'completed' }`. The client renders a success turn tail as a quiet row ("a quiet row IS the success signal"), so the user saw the thinking stream stop and nothing else. There was no error, no notice, and no hint that the answer was truncated.

This is the same silent-settlement failure class as the 2026-12-07 empty-stream incident, one layer higher: that note fixed "an attempt is complete only when `message_end` was observed"; this one fixes "a completed message can still be a truncated turn". The stream was healthy — `message_end` arrived with `stop_reason: max_tokens` — so the wire retry contract correctly did not retry.

At the time of this change the per-request cap itself was hardcoded (`DEFAULT_MAX_TOKENS = 16384`), and the user's `config.json` `maxOutputTokens` was a CLI-era knob the native provider did not read. Making the cap configurable shipped separately right after this change — see [the output-cap note](../architecture/2026-12-08-native-output-cap.md). This note's contract is independent of the cap value: it is correct at 16k, 128k, or any resolved tier.

## Decision

`max_tokens` is a first-class, sticky turn outcome (DSH parity):

- `runTurn` records the fact when any round settles with `stop_reason === 'max_tokens'`, BEFORE the no-tool-calls branch. The fact is sticky for the turn: the Stop-hook seam can force a further round after a truncated one, and that round's `end_turn` must not downgrade the outcome. A real error (maxTurns exhaustion, permission interrupt, thrown failure) outranks it; otherwise the result frame's neutral reason becomes `max-tokens`.
- The host adapter maps the neutral reason to the wire `terminal_reason: 'max_tokens'`. The result frame remains `subtype: 'success'`, `is_error: false`: a truncated turn is a completed turn with partial output, not a failure.
- The durable `turn/end` event gains `reason: 'max-tokens'` (the log vocabulary is extended; `TURN_END_REASONS` validates it).
- The transcript renders a persistent warning notice between the closing assistant and the turn-tail: warning dot + "已达到输出 token 上限" + "回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。" (en/zh dictionary keys `turn.maxTokens`, `turn.maxTokens.hint`). The partial output stays above the notice; the tail row keeps its quiet-success shape, its usage pills, and its fork/rewind actions. No auto-continuation — recovery is the user sending "continue", exactly like DSH.

## Alternatives considered

**Emit a loop `informational` frame instead of a turn outcome.** Informational frames are English-only server copy outside the client dictionary, and they are a separate transcript row with no turn-end semantics: the persisted result frame would still say `completed`, so a reload or a second client would lose the truncation fact. The turn outcome is the durable, replayable signal.

**Settle the turn as `is_error: true`.** It would make the first-line UI loud, but it misclassifies a warning as a failure: the transcript's failed-turn styling would claim the turn produced nothing usable, while the partial output is real and the fork anchor should stay on this turn. DSH keeps a separate max-tokens end reason for the same reason.

**Auto-continue the truncated turn.** The truncation happened mid-thinking, so a forced continuation re-enters an incomplete thought without the model having produced any answer frame. DSH does not auto-continue either; the notice tells the user the supported recovery. Revisit only if a future cap decision makes truncation common.

**Also wire `config.maxOutputTokens` / per-model caps at the same time.** Deferred by explicit user decision (2026-12-08: "先做A，B我要再考虑下"); the cap work shipped separately as [the output-cap note](../architecture/2026-12-08-native-output-cap.md). The notice is correct at any cap, so the split cost nothing.

## Consequences

- **Bought:** an output-cap truncation can no longer masquerade as a completed empty answer. The transcript keeps the partial output, names the cause, and tells the user how to resume; the durable log records `max-tokens` for a resumed/replayed session.
- **Cost:** a new durable turn/end reason. An older build reading a new log rejects unknown reasons as corruption, so downgrading after a truncated turn needs care (the same forward-compat cost `forked` already carries).
- Existing sessions are not rewritten: the 2026-12-08 incident's persisted result frame keeps `terminal_reason: 'completed'`, so it still renders as it did.
- The subagent/dream/structured runners share `runTurn` and settle their nested turns with the same neutral outcome, but they pass `emitResult: false` — a sidechain turn has no result frame, so the transcript notice (keyed on the result frame's `terminal_reason`) is main-thread only. Sidechain transcripts have no turn tail to anchor it to.
- The request cap no longer stays at 16,384: [the output-cap note](../architecture/2026-12-08-native-output-cap.md) makes it a profile/catalog/listing/global resolution, with this outcome contract applied at whatever cap resolves.