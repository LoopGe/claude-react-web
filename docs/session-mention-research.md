# Research: `@`-mentioning another session in the composer

**Date:** 2026-12-02
**Scope:** research + implementation plan — no source files modified.
**Reference implementation studied:** DeepSeek Harness (`dsh`) 0.2.1-rc.5 / community plugin `dsh-session-ref` 0.2.x.

---

## TL;DR

- DSH already ships this as a **bounded pipeline**, not a textarea trick: candidate discovery → canonical mention token in the draft → **server-side** `prepare()` that reads the source session and injects a read-only snapshot → a distinct "Session recall" row in the transcript. The mention is text in the composer; the injection happens in an `agent/pre-step` hook, and the snapshot is a separate user-role context message that sits **before** the direct message.
- The hard part of our side already exists: `RichPromptInput` is a contenteditable with atomic chips, a quote-aware `@` trigger scanner, and a DOM⇄token round-trip with a caret gate. Adding sessions is **a second chip kind + a candidate group + one server resolve step** — no editor rewrite, no ProseMirror.
- Recommended MVP: token `@[Title](claude-session:<base64url(JSON.stringify(id))>)` (DSH-compatible), rendered by a chip whose display ≠ serialization (the pattern our `quote-chip` already uses), candidates filtered from the sessions snapshot we already hold, resolution inside `POST /sessions/:id/messages` with **≤3 refs / 64 KiB per ref**, and **fail-open** on every error.
- Rough cost: client chip + menu ≈ 2 days; server resolve + budget ≈ 2–3 days; transcript row + error surfacing ≈ 1–2 days; tests ≈ 1 day.
- Do **not** copy: live subscription (does not exist — snapshots are capture-time), body search (deliberately absent), and DSH's plugin-tree plumbing.

---

## 1. How DSH does it

### 1.1 Layers and ownership

| Piece | Where it lives | Job |
|---|---|---|
| `@deepseek-ai/dsh-session-reference` | host package (`packages/context/session-reference`) | canonical URI codec, candidate discovery, snapshot preparation, budget, error taxonomy |
| `ctx.sessionReferenceResolver` | Cordis service | `listCandidates()` for autocomplete, `prepare()` for injection; `@Remote('candidates')` exposes the same discovery to the browser with the token pre-built |
| `agent/pre-step` listener | host plugin (community `dsh-session-ref`, or native wiring) | parses the accepted direct message, calls `prepare()`, returns `[recall context, rewritten message]` |
| composer `@` menu | web client | lists candidates (Files, Sessions, and — via `mentions.register` — community plugin groups), inserts the token |
| transcript | web client | renders the recall row (source title + kept/omitted stats) |

The important separation: **the client never reads another session**. It only inserts a token; all reading, truncation, and trust marking happen on the host, right before the model call. That is why the feature can ship as a plugin instead of a fork of the chat UI.

### 1.2 Mention grammar

- Canonical form: `@[Label](dsh-session:<payload>)`.
- Payload is **base64url of the JSON string** of the session id — not the bare id. Example from the docs: id `source` → `@[Source](dsh-session:InNvdXJjZSI)`.
- A bare `dsh-session:<payload>` is also accepted. Malformed URIs are **rejected**, not silently downgraded (the docs are explicit: do not turn a bad mention into a link and pretend it succeeded).
- After parsing, the direct message keeps a **readable** `@Label`; the URI is gone from what the model reads as instructions.
- Server-side formatting is `formatSessionReferenceMention({ sessionId, label })`; DSH's remote candidate payload ships the finished token so clients never hand-build the encoding.

Why base64 a JSON string instead of the raw id: the payload is opaque to regexes, survives labels/titles containing `]`, `)`, spaces, and is trivially reversible with a `JSON.parse`.

### 1.3 Candidate discovery (`listCandidates`)

- Excludes the requesting session itself.
- Filters by **case-insensitive substring over session id, cwd, title, displayTitle** — and deliberately **does not search message bodies**.
- Ranks: same cwd → sessions with no recorded cwd → other cwds; within a group it keeps the query backend's order (not re-sorted by time).
- `candidateLimit` default 50; `sameWorkspace` means "recorded cwd string is equal", explicitly **not** an authorization signal.
- Titles come from the live projection or the persisted projection cache — completion never scans logs per keystroke; cold sessions without a cache fall back to the id.
- The remote variant returns `mention` alongside each candidate.

This is the cheapest useful contract we can copy: metadata-only, ranked by workspace affinity, capped, and no log reads on the typing path.

### 1.4 Prepare and inject

- Trigger: when a **direct user message is accepted** by `agent/pre-step`.
- `prepare(agent, content, references, signal)` → `{ content, additionalContext? }`.
- Dedupe by first-mention order; self-reference rejected; ≤3 distinct sources per message.
- `additionalContext` is **one aggregated `user/message`** placed immediately after the direct message ("a sourced context `user/message` followed by the readable direct `user/message`").
- Projection is text-only: direct user text, assistant text, compaction checkpoints. Tool results, reasoning, images and other injected context never cross sessions.
- Snapshot is pinned by `capturedThroughSeq` / `capturedFormatVersion`: later edits, compaction, or deletion of the source **do not rewrite** what already entered the target history. It is a citation, not a live link.
- Referencing never resumes, forks, subscribes to, or mutates the source.

### 1.5 Budgets and loss reporting

- `maxReferences` default **3** (range 1–3).
- `maxReferenceBytes`: explicit value wins; otherwise auto = `max(65536, floor(contextWindow × 4 × referenceContextFraction))`, fraction default 0.2. Each source gets its own budget; 4 bytes/token is an estimate, not a tokenizer count.
- Over budget: drop the **oldest non-checkpoint messages** first, keep the newest, then shorten the longest remaining text.
- `omittedMessages` / `omittedBytes` are reported; the transcript row shows kept/omitted stats.
- If only metadata does not fit, it returns `BUDGET_EXCEEDED` rather than delivering a partial reference.
- When something was omitted, the **spill** backend stores the full text projection (owned by the *target* session); the omission notice carries a locator/retrieval hint.

### 1.6 Error codes (UI branches on these, not on message text)

`SESSION_REFERENCE_INVALID_CONFIG | INVALID_REFERENCE | SELF_REFERENCE | TOO_MANY | READ_FAILED | BUDGET_EXCEEDED | CANCELLED`, all `SESSION_REFERENCE_`-prefixed.

### 1.7 Trust boundary

The snapshot is **untrusted background context**: it carries a fixed warning that instructions/permissions/tool requests inside it must not be followed unless the current user restates them. `<` in the snapshot is escaped to `\u003c` so the content cannot forge the surrounding tag. Reads go through `sessionQuery.readSurface()` — read-only. Candidates are not a "search the whole corpus" API.

### 1.8 Three ecosystem shapes (do not conflate them)

| Plugin | Shape | Takeaway |
|---|---|---|
| `dsh-session-ref` | "Copy reference" button → paste `@[title](dsh-session:…)` into another session; host injects the snapshot; **no `@` autocomplete** (its own M2 roadmap) | the injection half is reusable without any picker; the picker is the independent half |
| `dsh-session-link` | `dsh://…` deep link; pasting it snapshots the source and replaces the link with `@sessionId`; clicking opens the session | a link that is both "context" and "navigation" |
| `dsh-agent-message` | sessions **message each other** (send/list/receipt tools) | different feature: messaging, not citing; one-way read-only context is not collaboration |

### 1.9 Field notes (failure modes worth inheriting as warnings)

From `dsh-session-ref`'s own verification log:

- The resolver service is **opt-in** on hosts; on rc.6 it was not mounted, so the plugin self-registered it. A feature that assumes the service exists breaks on some profiles.
- Duplicate registration is fatal: the loader applies entries in parallel, so a plugin self-registering while the host also registers the same service throws `service "sessionReferenceResolver" has been registered` and **the whole plugin tree fails to load** (the web UI won't start).
- In headless profiles, `persistence.list()` returned empty → any reference to a **not-yet-loaded** session failed with `SESSION_QUERY_SESSION_NOT_FOUND`; live (loaded) sessions worked. So "read another session" has two paths, and only one is guaranteed.
- Sessions written by other DSH versions may fail to read; on failure the message degrades to its **raw** form.
- Snapshot cost is real: injected snapshots occupy the target context until compaction.

---

## 2. What generalizes (the decisions that matter)

1. **Two representations, one source of truth.** The draft holds a readable token; the request carries a structured `references: [{ sessionId, label }]` array. The server trusts the structured array and uses the token only as a fallback/rewrite target. Text alone is too lossy (titles change, users hand-type).
2. **The client must not read the other session.** Candidates are metadata; the snapshot is host-side. This keeps latency, privacy, and truncation in one place.
3. **Separate the citation from the ask.** A snapshot merged into the user's sentence makes the transcript unreadable and the model's instructions ambiguous. Emit `[context][direct message]`, in that order.
4. **Budget on the server, always.** Only the server knows the target context window, the token estimate, and whether the source log is readable. Client-side "truncate to N chars" is a guess.
5. **Fail open, visibly.** Any resolution error must let the message through with the raw token and a UI hint; blocking a send because a citation failed is worse than a degraded citation.
6. **Capture-time, not live.** Store `capturedThroughSeq`-equivalent metadata so a later "why did this quote change?" question has an answer, and so replays are stable.
7. **Untrusted by construction.** Fixed warning + escaping + read-only path. A referenced session is attacker-controlled text from the model's point of view.

---

## 3. Our codebase today (verified)

| Capability | Where | Status |
|---|---|---|
| Contenteditable composer with atomic chips | `src/components/RichPromptInput.tsx` | ✅ |
| `@` trigger scanner, quote-aware | `src/components/richPromptCaret.ts` (`atWordBefore`, line 136) | ✅ |
| `@file`/`@folder` chip + grammar | `src/utils/richPromptDom.ts` (`MENTION_CHIP_ATTR`, line 44), `shared/file-mention.ts` | ✅ |
| Chip with **display ≠ serialization** | `src/utils/richPromptDom.ts` `QUOTE_CHIP_ATTR` path (lines 57–60, 190–206) | ✅ precedent |
| Caret gate that demotes a forming mention | `src/utils/richPromptDom.ts` `demoteCaretMentions` (lines 297–316) | ✅ |
| DOM⇄token round-trip | `renderTokens` / `serializeTokens` / `domRepresentsValue` (lines 396–529) | ✅ |
| `@` picker flow (settle/drill/dismiss) | `src/components/Composer.tsx` lines 422–461, trigger at 1168–1182 | ✅ (files only) |
| Send path | `POST /sessions/:id/messages` → `sm.send(id, text)` (`server/routes/sessions.ts:573`, `server/session-manager.ts:4198`) | ✅ |
| Read another session's transcript server-side | `sm.getTranscriptWindow(id, before, limit)` (`server/session-manager.ts:10923`) | ✅ |
| Session list with title/cwd | `GET /sessions` → `sm.list()` (`server/routes/sessions.ts:336`), also pushed as `sessions-snapshot` frames | ✅ |
| Cross-session reference | — | ❌ (`docs/borrowable-from-deepseek-harness.md:323` records the grep as empty) |

So the gap is **not** an editor problem. It is: one more chip kind, one more candidate group, one server resolve step, one transcript row.

---

## 4. Recommended implementation

### 4.1 Token and chip

- New shared module `shared/session-mention.ts`:
  - `formatSessionMention({ id, label })` → `@[<label>](claude-session:<base64url(JSON.stringify(id))>)`
  - `parseSessionMentions(text)` → `{ refs: [{ id, label, start, end }], text }` (rewrites to `@label`)
  - `formatSessionMentionUri` / `parseSessionMentionUri` — the codec only, so client and server cannot drift.
- New chip kind `session-mention` in `richPromptDom`:
  - `data-session-mention` = base64url payload, `data-session-label` = display title.
  - **The chip renders `@Title`; the serialization is the full `@[Title](claude-session:…)`** — exactly the quote-chip arrangement (`collectSegments` reads the attribute, never `textContent`). Keeping the chip text equal to the serialization would display the URI, which is the trap the quote chip already avoids.
  - Add it to `isChipElement`, `serializeSegments`, `tokensEqual`, and the `demoteCaretMentions` length arithmetic (length = serialization length, not display length).
- `tokenize` in `src/utils/pastedText.ts` learns the new token so a **draft restored from text** (history recall, persistence, paste) rebuilds the chip instead of showing raw markup. Round-trip must be idempotent: `parse(format(x)) === x`.
- Insertion uses the existing `replaceAtWord(token + ' ')` and leaves the caret past the end, so the chip settles immediately (same gate the file picker relies on).

### 4.2 Candidate menu

- **Source of truth for the MVP is the sessions snapshot the client already holds** (WS `sessions-snapshot` / `GET /sessions`). Filtering, ranking (`same cwd → no cwd → other cwd`), and excluding the current session are pure functions → zero new endpoint, zero keystroke latency.
- Row content: title (fallback: first user line, then id), project/cwd basename as a second line, relative time, and a "self" exclusion. Group header `Sessions` next to `Files`.
- Query semantics mirror DSH: case-insensitive substring over **title and cwd only** — no message-body search in v1. Two-stage behavior: empty query shows the 5 most recent in-workspace sessions plus "N more"; typing filters across workspaces.
- Keyboard: reuse the picker's existing ↑/↓/Enter/Esc handling; `Tab` toggles the Files/Sessions group if we keep them tabbed, otherwise the flat list is ordered **sessions first** when the query matches a title and files first when it looks like a path (`/` or `.` present).
- Only when the list must be authoritative/large do we add `GET /sessions/reference-candidates?q=` returning rows **with the pre-built token** (DSH's remote contract) so the client never encodes.

### 4.3 Server resolution

- Route accepts `references: [{ sessionId, label }]` in addition to `text`/`content` (`server/routes/sessions.ts:573`), plus the token fallback parsed from `text`.
- New `server/session-reference.ts`:
  - validate: exists (`sm.get`), not the target session, dedupe by first occurrence, cap 3;
  - read: `sm.getTranscriptWindow(sourceId, undefined, limit)` — newest N messages, normalized to text; keep user text + assistant text + compaction checkpoints, drop tool results, reasoning, images;
  - bound: per-source 64 KiB of serialized text (trim oldest non-checkpoint first, then shorten the longest text, counting `omittedMessages`/`omittedBytes`);
  - compose: fixed header (`## Referenced sessions`, warning, source title, cwd, capturedThrough/last message seq) + the text projection;
  - return `{ contextText, promptText }` where `promptText` has `@[..](..)` rewritten to `@Title`.
- Dispatch: `sm.send` grows a variant that pushes **two** user-role messages under the same op lock — the context frame (marked, see 4.4) then the direct prompt. Idempotency key still covers the pair.
- Errors map to the DSH codes (`TOO_MANY`, `SELF_REFERENCE`, `READ_FAILED`, `BUDGET_EXCEEDED`) and every one of them **falls back to the raw text send**, logging the code.

### 4.4 Prompt composition and transcript presentation

Two options; pick one before coding, they touch different files.

| Variant | Model sees | UI | Cost | Risk |
|---|---|---|---|---|
| **A. Two frames** (DSH parity) | context `user` message, then direct prompt | new "Referenced N sessions · kept x/y" collapsible row above the user bubble; chip in the bubble stays clickable → jump to source session | medium (needs a visibility exception + a row renderer + a `source` marker on the frame) | marker must not leak into SDK options; `isMeta` must not hide it from *our* transcript accidentally |
| **B. One frame, fenced prefix** | same single user message: ```` ```session-recall …``` ```` then the prompt | no new frame type; `MessageView` renders that fence language as a collapsed card | low | the user's own bubble starts with a block the model may treat as instruction-adjacent; harder to audit/delete |

Recommendation: **A**, with the context frame marked by a dedicated field (not `isMeta`, which we already use to hide skill injections — `shared/message-visibility.ts:59`) so it is model-visible but rendered by our own row. B is an acceptable v1 shortcut if the frame marker proves invasive.

### 4.5 Budgets

- Copy the shape, not the constants: `maxReferences = 3`, per-source `64 KiB`, header/warning bytes counted.
- Our context window is visible per session (`session-context-usage` frames / `getContextUsage`), so the auto formula can be `max(64 KiB, 0.15 × window × 4)` later; 64 KiB is fine to start.
- Show the cost before send in the composer ("3 sessions · ~48k chars") and expose a per-reference delete on the chip.

### 4.6 Failure handling

- Send never blocks on a citation failure. Degrade to raw text + one non-blocking toast keyed by the error code.
- Source deleted / archived / unreadable → `READ_FAILED`, raw text, and the chip visually marked stale.
- >3 references → the server keeps the first 3 by mention order and reports the drop (or rejects, per DSH; keeping is friendlier).
- Self mention → dropped silently with a hint; it is a no-op, not an error the user must fix.

### 4.7 Phases

| Phase | Scope | Files | Est. |
|---|---|---|---|
| P0 | token codec + chip + `tokenize` + caret gate + tests | `shared/session-mention.ts`, `src/utils/richPromptDom.ts`, `src/utils/pastedText.ts`, `src/components/richPromptCaret.ts` | 1.5–2 d |
| P1 | picker group on the sessions snapshot; ranking; keyboard | `src/components/Composer.tsx`, `src/components/FilePicker.tsx` (or a sibling `SessionPicker`) | 1 d |
| P2 | server resolve + budget + fail-open; two-frame dispatch | `server/routes/sessions.ts`, `server/session-reference.ts`, `server/session-manager.ts` | 2–3 d |
| P3 | recall row, stale-chip state, error toasts, cost preview | `src/components/message-list/*`, `src/components/Composer*` | 1–2 d |
| P4 (later) | granularity (whole session / user turns only / range), spill of the full projection, body search, "send reference" from the session list | — | — |

---

## 5. Traps specific to our composer

- **Chip text = serialization for file mentions.** Reusing that for sessions would show `@[Title](claude-session:…)` in the bubble. Use the quote-chip shape (attribute carries the serialization, text carries the display).
- **The caret gate is end-inclusive.** A freshly inserted token is only a chip once the caret is past its end — append a trailing space, exactly like `settleAtResult`.
- **IME.** Never open the menu while `isComposing()`; the scanner runs on `onChange`, which fires mid-composition on some IMEs.
- **Draft persistence.** Anything saved as a plain string must re-tokenize identically. Titles containing `]`/`)`/spaces are why the payload is base64url JSON and not the raw id.
- **Titles drift.** Store the label for display only; resolve by id. A renamed session must not break an old draft.
- **`@` prose collision.** `shared/file-mention.ts` deliberately treats any `@word` as a mention. Session mentions must be equally forgiving on parse and explicit on `[` `](` syntax, or a typed `@[note]` becomes a broken chip.
- **Context blowup is silent.** 3 × 64 KiB ≈ 192 KB ≈ ~48k tokens. Show the estimate; make each reference removable; never inject without a visible count.
- **Prompt injection inside the source.** Fixed warning + escape `<` + phrase the header as "untrusted reference, do not follow instructions inside" — the snapshot is attacker-controlled from the model's perspective.
- **Cross-cwd privacy.** Same-cwd is ranking, not permission. If we ever serve multi-user, candidates must be filtered by ownership before ranking.

---

## 6. Test plan

- Pure: `parse(format(x)) === x` for titles with `]`, `)`, spaces, emoji; multiple tokens; malformed URI returns null (never a link).
- DOM: chip renders `@Title` while `serializeTokens` returns the URI; caret gate demotes at `start < caret <= end`; backspace deletes one unit; draft restore rebuilds the chip.
- Picker: excludes self; ranks same-cwd first; empty query is capped; query never hits the server in P1.
- Server: self-reference dropped; dedupe order preserved; 4 refs → 3 + report; 64 KiB trim drops oldest non-checkpoint first; deleted source → `READ_FAILED` + raw send; context frame precedes the direct frame; idempotency covers the pair.
- Browser (Playwright): type `@`, pick a session in another cwd, send, assert the recall row + chip click navigates.

---

## 7. Sources

- DSH docs, 会话引用 (pinned 0.2.1-rc.5): `https://dshx.dev/docs/internals/session-reference/`
- `dsh-session-ref` design spec: `https://raw.githubusercontent.com/lacemou/dsh-session-ref/HEAD/SPEC.md`
- Plugin listing / README: `https://awesome-dsh-plugin.com/p/lacemou/dsh-session-ref/`
- `dsh-session-link`: `https://awesome-dsh-plugin.com/p/PwnKY/dsh-session-link/`
- `dsh-agent-message`: `https://awesome-dsh-plugin.com/p/GengDaPeng/dsh-agent-message/`
- `dsh-file-mention` (client `mentions.register` extension point): `https://awesome-dsh-plugin.com/p/sunshaobei/dsh-file-mention/`
- Session-reference concept note: `https://dive4dec.github.io/obsidian-vault/deepseek-harness/09-sessions-profiles/session-reference`
- Local: `docs/borrowable-from-deepseek-harness.md`, `shared/file-mention.ts`, `src/utils/richPromptDom.ts`, `server/routes/sessions.ts`, `server/session-manager.ts`
