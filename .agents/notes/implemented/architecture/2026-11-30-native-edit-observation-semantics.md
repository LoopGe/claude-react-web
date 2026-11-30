# Agent Note: Native Edit accepts any read observation (DSH semantics)

Status: implemented

## Problem

Native Edit required a COMPLETE-read proof: the model had to read the file from line 1 to EOF (one window, or an exact next-line continuation chain) before `assertEditable` would authorize a mutation. A partial `offset`/`limit` window — the normal way to inspect one region of a large file — never accrued evidence, so editing after a targeted read failed with `file must be read completely before editing` and forced full-file rereads that spend turns and context. The notebook render path recorded no read-state at all, so a rendered `.ipynb` could not be edited without a second raw-text read.

The stricter rule was CLI-parity by choice ([native readFile](2026-11-16-native-read-file.md)), but the protection it buys over "any read of the current version" is marginal: Edit already re-verifies the observed file identity before opening, re-checks it inside the writable handle, and verifies exact readback — a stale or externally-changed version is rejected regardless of how much of it was read. DSH (`deepseek-harness`, `packages/fs/fs-observation-policy` + `tool-fs/src/read.ts`) makes exactly this trade: ANY successful read records a present observation with a version; `edit` requires only that observation and performs a version-guarded mutation. The user chose DSH semantics.

## Decision

`NativeReadState` splits the single `seeded` proof into two facts per entry:

- `observed` — the last read observation of a version: ANY successful model text window (partial, mid-file, non-chained included), a seeded complete host read, a notebook render's whole-file read (`observeModelRead`), or a verified successful Edit. This is the ONLY fact `assertEditable` consumes. The refusal is `file must be read before editing`; a version mismatch is `file changed since its last read` and still drops the entry.
- `modelComplete` — a COMPLETE read (line 1 to EOF, or an exact continuation chain reaching EOF) handed to the MODEL. Only this answers the repeat-Read "Wasted call" dedupe (`unchangedSinceRead`). The 8 MiB ceiling on accruing this proof is gone — it existed only because the proof doubled as edit evidence; Edit's own 8 MiB original/computed/readback caps are unchanged and now solely own the size limit.

The candidate chain, host-seed handshake (`observeHost` → manager mtime+identity `seedReadState`), 256-target LRU, and the clear/resume/fork/destroy resets are unchanged; identity invalidation now prunes all three version-bound facts (`observed`, `modelComplete`, `candidate`) uniformly. A notebook Read now records `observed` (the raw document was read whole and identity-verified) but never a continuation candidate or `modelComplete` — rendered lines are not byte windows, so a notebook read always re-parses. The Edit tool guidance says a partial read of the current version is enough. It deliberately does NOT carry DSH's "unless you just created it" exemption: native Write records no read-state (unchanged from the readFile project's explicit deferral of Write policy), so an Edit right after a Write still requires a Read. Media (image/PDF) reads still record nothing.

This supersedes the complete-read edit-evidence rule of [native readFile](2026-11-16-native-read-file.md); everything else in that note (containment, host-read contract, seed handshake, handle discipline, caps) stands.

## Alternatives considered

- **Keep the CLI-parity complete-read proof.** Rejected by user decision: it forces multi-window rereads before ordinary targeted edits, while the identity/CAS checks already provide the anti-stale protection the completeness rule was reaching for.
- **Drop read-before-edit entirely (DSH's bare provider without the policy plugin).** Rejected: the observation gate is cheap and keeps the model anchored to a version it actually saw; DSH itself ships the policy plugin as its default composition.
- **Let any partial read also answer the repeat-Read dedupe.** Rejected: "Wasted call — unchanged, refer to the content you already have" would lie when the model only saw a window. The dedupe keeps its complete-read requirement.
- **Keep the 8 MiB cap on the complete-read proof.** Rejected: with Edit enforcing its own cap at execution, a second ceiling in the state only produced a confusing second refusal path for large-file reads.

## Consequences

The model can inspect one region and edit it in two calls, matching DSH and removing the most common native Edit refusal. The cost is knowingly accepted: the model may edit a file it has only partially seen, so a unique-match `old_string` can match text outside the read window — the exact-match/unique-match rules and the version guard are the remaining protection, as in DSH. Notebook files become editable after their rendered read. A verified successful Edit still marks the post-edit version as `modelComplete` (pre-existing parity): a repeat full Read of a file the model only partially saw, then edited, answers "Wasted call" even though the model never saw the untouched remainder — accepted because the edit itself certified the full new bytes. Recall exclusion (`readPaths`) now also counts partial and notebook reads, so a memory file the model merely glanced at is not re-injected. The dedupe rule, continuation fast path, and every freshness/containment guarantee are unchanged; e2e recovery behavior (reread after clear/resume/fork) is unchanged because observations are as non-durable as the proofs they replace.