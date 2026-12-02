# Research: the full mention taxonomy for the composer

**Date:** 2026-12-02
**Scope:** research only — companion to `session-mention-research.md`. No source files modified.
**Question:** what mention types exist beyond `@session`, how each is implemented elsewhere, and what a single mechanism for all of them looks like in this repo.

---

## TL;DR

- Practical clients converge on **~14 mention types**, and they split into **three families** that behave differently end-to-end: **pointer** (a path/symbol the model resolves with a tool), **payload** (text the host reads and injects under a budget), **action** (the token changes *routing*, not context). Getting this classification right is more important than the list itself — it decides who resolves, whether there is a snapshot, and how failure is handled.
- DSH does not implement 14 features; it implements **one input-trigger menu with "sources."** Only four are native (files, folders, sessions, subagents), plus skills on a separate `$` trigger; plugins, message quotes, rooms, plugin groups are community additions layered on the same menu and slot contracts.
- Cursor has the widest shipped catalogue (`@Files/@Folders/@Code/@Docs/@Git/@Web/@Definitions/@Chats/@Terminals/@Browser/@Commit`), Copilot splits into participants (`@workspace/@github/@terminal`) and variables (`#file/#selection/#symbol`), Continue has an explicit provider registry, Claude Code stays deliberately narrow (`@file/@dir/@MCP-resource/@file#5-10`).
- We ship exactly two (`@file`, `@folder`) plus quote-by-selection and `/commands`. Session is the third, already planned. **The next cheapest high-value ones are `@quote` (90% already built), `@agent/@subagent`, and `@file#Lx-Ly`**; `@url/@docs` is the first one that needs a real server resolver; `@symbol`/`@codebase` are the least worth building because our agent already searches.
- Architecturally: **one registry with three interfaces** (candidate source, chip codec, host resolver). Without it, every new type becomes a bespoke picker and a bespoke prompt hack.

---

## 1. The taxonomy

| # | Type | Typical token | Family | What the model gets | Who resolves |
|---|---|---|---|---|---|
| 1 | File | `@src/a.ts` | pointer | path; reads via tool | tool |
| 2 | Folder | `@src/components/` | pointer | path / listing | tool |
| 3 | File range | `@app.ts#5-10` | pointer | path + line range | tool (or host slice) |
| 4 | Code symbol | `@getUserById` | pointer | symbol → definition site | host (index/LSP) |
| 5 | Codebase / folder search | `@Codebase` | payload-ish | retrieved snippets | host (embeddings) |
| 6 | Docs collection | `@Docs` / `@docs:stripe` | payload | indexed snippets | host |
| 7 | URL / web | `@url:https://…`, `@Web` | payload | fetched page (or search result) | host, SSRF-guarded |
| 8 | MCP resource | `@github:repos/o/r/issues` | payload | resource content | MCP server |
| 9 | Terminal output | `@Terminals` / `@terminal` | payload | last command output | host |
| 10 | Git diff / commit | `@Commit`, `@Branch`, `@git diff` | payload | diff text | host |
| 11 | Diagnostics | `@Problems`, `@Lint Errors` | payload | diagnostics list | host |
| 12 | Session / past chat | `@Chats`, `@[t](dsh-session:…)` | payload | bounded transcript snapshot | host |
| 13 | Message quote | `@` menu → quote | payload (textual) | quoted fenced block | client transform |
| 14 | Skill | `$skill-name` | payload | skill body → `skill-invocation` | host (skill registry) |
| 15 | Plugin | `@plugin:<pkg>` | action + payload | plugin metadata / instruction to use it | host |
| 16 | Agent / subagent | `@reviewer`, subagent ref | action | dispatch a subagent under that agent | host |
| 17 | Room / team member | `@Mira` | action | relay the message to that member | host, re-checked at delivery |

(Attachments/images are *not* mentions — they ride the content-block channel. Slash commands are not mentions either; they are their own trigger with their own grammar.)

---

## 2. The three families (why this is the real design decision)

**Pointer** — the token is a *address*, not content. Nothing is injected; the model is expected to call `read`/`glob`/`grep`. Consequences: no budget, no snapshot, no provenance row, and `CLAUDE.md`-style side effects belong to the tool. Cursor and Claude Code both lean on this: Claude Code expands a file reference only up to the Read tool's token limit (25k by default, 256 KB hard cap) and a *directory* reference yields a listing, not contents.

**Payload** — the host reads the target and injects text before the model turn. Consequences: budget, truncation with loss reporting, capture-time pinning, an "untrusted content" warning, and a provenance row in the transcript. Session references, quotes, docs, URL fetches, terminal output, diffs, and skill bodies all live here.

**Action** — the mention changes *who handles the message* (dispatch a subagent, relay to a room member) rather than what the model reads. Consequences: it must be **leading-only** in practice, and the host must re-check authority at delivery time, failing closed — a stale picker must never turn an ordinary prompt into a mutation. DSH's room plugin states exactly this.

The failure mode to avoid: a single `@` grammar where the parser cannot tell pointer from payload, so a session token gets treated as a relative path (and rendered as a "file not found" card). **Family must be inferable from the token itself.**

---

## 3. How DSH generalizes it

- **One trigger menu, many "sources."** The room plugin contributes a `Room members` source to *DSH's built-in input-trigger menu*, and explicitly keeps "search, arrow-key navigation, Enter, Escape, pointer selection, accessibility semantics, and caret-safe insertion" native. That is the model to copy: the editor owns interaction; sources only supply candidates and a token.
- **Files/folders are path-only.** `FileReferenceCandidate` carries `{ path, kind: 'file' | 'directory' }` and an explicit contract: the provider sorts and namespaces access but **does not read file contents**; directories keep completion open, files finish it.
- **Sessions are payload** (`prepare()` → bounded snapshot, ≤3 sources, 64 KiB each, capture-time pinned, untrusted).
- **Subagents are action.** A mention lands as plain `@name` in the draft; the main model reads the roster from its system prompt and calls `call_agent` itself. The mention is a *hint plus roster entry*, not an enforced router — the host does not parse the name.
- **Skills use their own trigger** (`$`/`￥`, kebab-case, leading or after whitespace) and insert `$skill-name`; before the step the host loads the body through the skill registry and injects it as `skill-invocation` context.
- **Plugins get a group in the `@` menu** via the client `mentions.register` extension point; the pick inserts an atomic reference, the agent is told "the user specified this plugin," and the plugin's metadata arrives as runtime context. Hand-typing `@plugin:<package>` also works.
- **Quotes are client-only.** `@` → "quote message" lists this conversation's messages; the chip carries an index + excerpt; after send it becomes a fenced `【引用 · 用户】…【/引用】` block. No host resolver at all — a pure text transform. That is why it is the cheapest payload type to ship.
- **Sessions and plugins can also be reached by link**, not only mention (`dsh://…` deep links), which is the same feature with a different entry point.

**Takeaway:** DSH ships four native sources and lets the ecosystem add more on the *same* contract. The contract is small: candidates in, token out, optional host-side resolve.

---

## 4. Cross-client catalogue (what each product considers "enough")

| Client | Mentions | Notes |
|---|---|---|
| **Cursor** | `@Files`, `@Folders`, `@Code`, `@Docs`, `@Git`, `@Web`, `@Definitions`, `@Notepads`, `@Cursor Rules`, `@Past Chats`, `@Recent Changes`, `@Codebase`, `@Lint Errors`, `@Terminals`, `@Browser`, `@Commit` (working diff), `@Branch` | Category rows first (`Files →` opens a filtered submenu), ↑/↓/Enter nav, multiple attachments per prompt |
| **GitHub Copilot Chat** | participants `@workspace`, `@github`, `@terminal`, `@vscode`; variables `#file`, `#selection`, `#symbol` | Participants change scope; variables are pointers. Two trigger grammars on purpose |
| **Continue** | `@file`, `@code`, `@problems`, `@terminal`, `@folder`, `@docs`, `@url`, `@git diff`, `@open`, `@codebase` | Explicit **context-provider registry** in config — the closest published analogue to the interface proposed below |
| **Claude Code** | `@file`, `@dir`, `@<mcp-server>:<resource>`, `@file.ts#5-10` | Fuzzy path matching; file content capped (25k tokens / 256 KB); directory → listing; also injects `CLAUDE.md` for the referenced path; `CLAUDE_CODE_DISABLE_FILE_REFERENCES` turns the content lifting off |
| **DSH** | files, folders, sessions, subagents on `@`; skills on `$`; plugins, quotes, rooms via plugins | Sources registered into one trigger menu; payload types own a host resolver |
| **Ours** | `@file`, `@folder`; quote via selection; `/command`; `!bash` | File chips are **pointer-style with a nicety**: sent messages get live disk-state cards |

Two observations worth keeping: (1) nobody ships more than ~10 *types*; the rest is ecosystem; (2) the products that stay coherent (Continue, DSH) are the ones with a **registry**, not a switch-case per type.

---

## 5. Our current machinery, and the one contract it lacks

What already exists:

- **Editor** — contenteditable with atomic chips, `@` scanner (`atWordBefore`), caret gate, DOM⇄token round-trip, per-kind attributes (`CHIP_ATTR`, `MENTION_CHIP_ATTR`, `QUOTE_CHIP_ATTR`).
- **Tokenizer** — `tokenize` merges hits from three matchers (paste refs, quote runs, file mentions) by **document order, first start wins** (`src/utils/pastedText.ts:154-193`). This is the merge policy that a new mention kind must slot into.
- **Picker** — one file picker with folder-first flat order, settle/drill/dismiss (`src/components/Composer.tsx:422-461`).
- **Sent presentation** — `MentionCardRow` renders one card per `@file` with live disk state and click-to-open; a per-session stat provider feeds it.
- **Server** — `POST /sessions/:id/messages` → `sm.send`; transcripts readable via `sm.getTranscriptWindow`; skills, plugins, agents, MCP, git, terminal, uploads all have stores/routes already.

What is missing is not a list of features but **a way to add a type without touching five files**:

- the file grammar is `@` + non-space run (`shared/file-mention.ts:76`), so it happily swallows `@[Title](claude-session:…)`; a new structured token must be matched **before** it, and at equal start offsets "first pushed wins" is an accident, not a rule;
- the picker is typed to `FileSearchResult`;
- the chip is typed to `{ path, dir }`;
- the send path has no notion of "references" beyond text.

---

## 6. Proposed single mechanism

### 6.1 Client: `MentionSource`

```ts
interface MentionSource<C> {
  id: string                      // 'file' | 'session' | 'quote' | 'agent' | 'url' …
  group: string                   // menu header: Files / Sessions / Agents / Context
  order: number                   // group order in the menu
  triggers: readonly string[]     // '@' for most, '$' for skills, '#' for symbols
  /** Sync from local state, or async with AbortSignal. Never throws to the UI. */
  candidates(q: string, ctx: MentionContext, signal?: AbortSignal): Promise<C[]> | C[]
  /** Exact token text inserted at the caret (already canonical). */
  toToken(c: C): string
  /** Chip codec: display text ≠ serialization is allowed (the quote-chip rule). */
  chip(c: C): { attr: string; value: string; display: string; className: string }
  /** Parser priority — structured tokens must outrank bare-path tokens. */
  parsePriority: number
  maxPerMessage?: number
}
```

The registry owns: menu ordering, query routing, keyboard, insertion, and the **parse ordering contract** (sort by `parsePriority`, then longest match, then start index; a structured token may never be consumed by the bare-path matcher). A source never talks to the transcript renderer directly.

### 6.2 Server: `MentionResolver`

```ts
type Resolved = {
  promptText: string              // tokens rewritten to readable form
  context?: { text: string; family: 'payload'; provenance: Provenance }
  routing?: { kind: 'agent' | 'room'; target: string }   // action family
  error?: MentionErrorCode
}
interface MentionResolver {
  scheme: string                  // 'claude-session' | 'file' | 'url' | 'mcp' | 'skill'
  family: 'pointer' | 'payload' | 'action'
  resolve(refs: Ref[], ctx: ResolveContext): Promise<Resolved>
}
```

The orchestrator (one place, before dispatch) does: parse → group refs by scheme → dedupe across schemes → run resolvers in parallel → **aggregate budget globally** (not per resolver) → emit at most one context frame → fail open per ref. Pointer-family resolvers return a rewritten prompt and no context. Action-family resolvers return routing metadata and must be re-validated at delivery.

### 6.3 Menu UX

One list, group headers, DSH-style (not Cursor-style category rows): with a keyboard-driven composer, "type → filter → Enter" beats "pick a category → open submenu → filter → Enter". When the query matches a session title and a file path equally, ordering is by group order (sessions, agents, then files) — deterministic and documentable.

---

## 7. Priority for us

| Priority | Type | Why now | Cost | Reuses |
|---|---|---|---|---|
| **P0** | Session | already planned; highest information value per token | 4–6 d | session snapshot resolver (other doc) |
| **P1** | Message quote via `@` | the quote chip, renderer, and fenced-block transform already exist; only the `@` menu entry + list UI are new | 0.5–1 d | `QUOTE_CHIP_ATTR`, `formatQuoteText`, sent-message `QuotePreview` |
| **P1** | `@file#Lx-Ly` | cheap extension of the existing grammar; makes file mentions precise | 0.5 d | `shared/file-mention.ts`, tool read path |
| **P1** | Agent / subagent | we already have agent definitions and subagent transcripts; the mention is a routing hint + roster entry | 1–2 d | `agent-definition-store`, subagent catalog |
| **P2** | URL / docs | first real payload resolver; needs fetch + cache + SSRF (we already own `server/ssrf.ts`) | 1–2 d | `web-import`, `ssrf` |
| **P2** | Terminal output | one command's tail is exactly the context people mean by "look at this error" | 0.5–1 d | `terminal-store` / xterm serialize |
| **P2** | Git diff / commit | the review use case; we already compute diffs and snapshots | 1 d | `git.ts`, `git-routes` |
| **P2** | Plugin | matches our `app-plugins` contribution model; metadata-as-context is cheap | 1 d | `plugin-contributions` |
| **P2** | Skill (`$`) | skills are already first-class on the server; `$name` + body injection is the shortest path to "use this skill" | 1–2 d | `server/skills.ts` |
| **P3** | MCP resource | natural once `@` has a scheme; auth scoping is the hard part | 1–2 d | `mcp-*` |
| **P3** | Diagnostics | useful only if the app shows problems; otherwise dead weight | 0.5–1 d | — |
| **P3** | Symbol / definition | needs an index or LSP; our agent's grep/read covers most of it | 2–3 d | `edit-locate-routes` |
| **P3** | Codebase search | redundant with the agent's own search; high cost, low marginal value | 2 d+ | `session-search-index` |

Rule of thumb used above: value = how often a user knows *which* thing they mean; cost = editor work + server work + tests.

---

## 8. Traps (all of these bite at least once)

- **Grammar collision.** `@[Title](claude-session:…)` currently parses as a *file* mention because the file grammar accepts any `@non-space` run. Structured tokens must be matched first, and the bare-path grammar should reject a leading `@[`. Also: a title containing a space splits the bare-path token in half.
- **Merge policy is first-start-wins, not longest-match.** Equal start offsets are decided by push order (`pastedText.ts:154-193`). Define the order explicitly or a session token will lose to a file token nondeterministically when the tokenizer is refactored.
- **Quote runs are atomic and win over mentions inside them.** A session token inside a quoted message stays literal text — correct, but must be tested so it is not "fixed" later.
- **Display ≠ serialization for every payload chip.** The quote chip already establishes this; pointer chips (file) do the opposite (text = serialization). Do not unify them by accident.
- **One trigger, one family.** `@` for references, `$` for skills, `#` for symbols, `/` for commands. Overloading `@` for skills/commands recreates the ambiguity Copilot avoided with participants vs variables.
- **Async candidates.** Never block typing; cancel in flight on query change (DSH passes an `AbortSignal` end-to-end); a slow source must not delay the fast ones' render.
- **Budget must aggregate.** Three payload types each "within 64 KiB" is 192 KiB. Cap the total per message, and report per-reference omission.
- **Cross-type dedupe.** The same session cited twice, or a file cited as path *and* as symbol range, should collapse before counting against the cap.
- **Failure is per reference, not per message.** `READ_FAILED` on one URL must not block a send that also cites a file.
- **Security per family.** URL fetches go through the SSRF guard; MCP resources may be tenant-scoped; every payload snapshot is untrusted text with a fixed warning; `<` escaping applies to all injected text, not just sessions.
- **Stale references are a UI state.** A deleted session / moved file / expired URL should show as stale on the card and still send (fail open), not silently disappear.
- **Accessibility + IME.** Group headers need `aria` labels; never open the menu mid-composition.

---

## 9. Sources

- Cursor `@` mentions: `https://cursor.com/docs/context/mentions`, `https://cursor.com/help/customization/context`, and the category list `https://skyao.net/learning-cursor/docs/context/symbols/_print/`
- GitHub Copilot Chat context references: `https://learn.microsoft.com/zh-cn/visualstudio/ide/copilot-chat-context-references?view=visualstudio`
- Continue context providers: `https://docs.continue.dev/customize/deep-dives/custom-providers`
- Claude Code file/dir/MCP references and limits: `https://code.claude.com/docs/en/common-workflows`
- DSH file-reference contract and session-reference contract: `https://dshx.dev/docs/internals/session-reference/` (the file-reference page shares the same type tables)
- DSH message quote plugin: `https://awesome-dsh-plugin.com/p/qipengxiang/dsh-message-quote/`
- DSH plugin mention group / `@plugin:`: `https://awesome-dsh-plugin.com/p/CatLollipop/dsh-composer-draft-cache/`
- DSH subagent mention (built-in trigger reused by agents-md): `https://www.dshplugin.store/plugin/dingyi222666/dsh-agents-md`
- DSH skill `$` mention: `https://www.npmjs.com/package/dsh-composer-skill-mention`
- DSH room-member source on the built-in trigger menu: `https://awesome-dsh-plugin.com/p/ishuowang/dsh-agent-team-room/`
- Local: `shared/file-mention.ts`, `src/utils/pastedText.ts`, `src/utils/richPromptDom.ts`, `src/components/Composer.tsx`, `src/components/message-list/MentionCardRow.tsx`, `server/routes/sessions.ts`, `docs/session-mention-research.md`
