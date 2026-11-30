# Agent Note: Shared `.agents/skills` roots and default install landing

Status: implemented

## Problem

Skills installed through this app land only in Claude-native roots (`<cwd>/.claude/skills`, `~/.claude/skills`). Other agent tools that follow the cross-client Agent Skills convention — DSH's skill-filesystem scans `<projectRoot>/.agents/skills` and `~/.agents/skills` — cannot see them, and skills those tools install are invisible to the native provider. A user running both harnesses against one repository maintains two copies of the same skill or loses access on one side.

The Claude CLI itself does not live-scan `.agents/skills`: in the 2.1.322 binary the only `.agents/skills` code is the settings-import flow that copies foreign skills into `.claude/skills`. The claude provider's discovery is CLI-owned, so any app-side change to shared roots is native-only by construction.

## Decision

`SkillScope` carries two additional writable scopes, `agents-project` (`<cwd>/.agents/skills`) and `agents-user` (`~/.agents/skills`, resolved from `os.homedir()`, deliberately NOT relocated by `CLAUDE_CONFIG_DIR`). The bare `user`/`project` scopes keep their Claude-native roots for existing skills and explicit API callers. `server/skills.ts` remains the single root resolver (`skillRoot`), so every read/write path — get/create/update/delete/import, remote install and update — serves all four scopes through the same guard and path-escape checks.

`listSkills` scans the four roots in a fixed order — agents-user, user, agents-project, project — and that order IS the same-name precedence contract: the native catalog dedupes last-wins, so project `.claude` > project `.agents` > user `.claude` > user `.agents` (client-native wins within a level, project wins over user, matching DSH's rank semantics). Plugin realpath dedup is unchanged. `shared/skills.ts` owns the vocabulary's single decision points: `WRITABLE_SKILL_SCOPES` (the one enumeration behind the server guard, route parser and model-tool schema), `isProjectSkillScope`/`isUserSkillScope` (cwd requirements, reload targeting, preview cwd-qualification, target-picker gating) and `skillScopePrecedence` (the rank client resolvers sort and dedup by, mirroring the scan order).

Installs default to the shared roots: the create/import routes resolve an omitted scope to `agents-project`, and the Skills tab's Project/User toggle sends `agents-project`/`agents-user` with a `${cwd}/.agents/skills` target hint (the toggle's type is exactly those two values — legacy scopes are not an install choice). The UI offers no install path into `.claude/skills`; existing Claude-native skills stay listed, editable, updatable and deletable, and direct API callers may still pass the legacy scopes explicitly. The model-facing skills-tools server exposes all four scopes, and its scope description recommends the agents roots for new skills.

Provider-aware surfaces: `providerDiscoversScope` encodes which roots a provider's own discovery reads (claude → Claude-native only, native → every writable root). The session Settings Loaded-skills row resolver and the skill-policy allowlist filter by it, so a claude session never previews or offers as enableable a shared-root skill the CLI cannot load. The row resolver also mirrors the catalog's validity rule — an invalid record never shadows a valid same-name one — before applying `skillScopePrecedence`.

## Alternatives considered

**Junction bridge into `.claude/skills`.** Installing into `.agents/skills` while maintaining a directory junction per skill under `.claude/skills` would keep app-installed skills visible to claude-provider sessions as well. Rejected by the user: it adds a junction lifecycle (create/update/delete must manage both ends) and depends on unverified CLI behavior — the CLI's import code skips symlinked sources for safety, and discovery's junction handling is not probe-confirmed. The accepted asymmetry is recorded under Consequences.

**Redefining `user`/`project` to mean the `.agents` roots.** Flipping the bare scopes' meaning would make every existing caller default to the shared roots with no new vocabulary, but it silently changes the target of recorded API calls and model-tool invocations, and legacy `.claude` skills would need a renamed scope anyway. Additive scopes keep both root families addressable.

**Extra scan roots without new scopes.** Adding `.agents` directories inside `listSkills` while keeping two scopes breaks the scope→root 1:1 invariant the whole write path relies on: records would list, but get/update/delete would resolve the wrong root and 404. The scope vocabulary is the root identity; extending it is the coherent move.

**A `$DSH_AGENTS_HOME`-style override for the shared user root.** DSH honors one; this app reads `os.homedir()` only. No user asked for relocation, and an env knob is speculative surface — the Claude-native user root keeps its own `CLAUDE_CONFIG_DIR` contract unchanged.

## Consequences

A skill installed through this app is visible to native sessions and to any tool scanning the shared convention, but NOT to claude-provider sessions — the CLI discovers only `.claude/skills`. Users who need a skill on both providers install it twice or use the CLI's own import. This is the accepted cost of choosing no bridge.

The native catalog's project root stays the spawn-time `opts.cwd` (the catalog is constructed once per session); entering a worktree does not re-root skill discovery, for either root family.

Test isolation: every suite that asserts exact skill lists pins `HOME`/`USERPROFILE` alongside `CLAUDE_CONFIG_DIR`, because the agents-user root is home-relative and a developer's real `~/.agents/skills` would otherwise leak into assertions.

## Deferred

Check for updates issues one request per writable scope, and each server-side `checkSkillUpdates` runs a full four-root `listSkills` scan — four scans per click, with repeated `git ls-remote` probes for a repo installed in several scopes. A single all-scopes endpoint (one scan, one probe per repo) or a scope-limited scan would remove the amplification; the per-scope shape predates this change and was kept to bound the diff.

## Related

- [Native provider Claude-plugin parity](2026-11-27-native-plugin-parity.md) — the read-only `plugin` scope in the same vocabulary.
- [Native skill invocation recovery](../architecture/2026-11-12-native-skill-invocation-recovery.md) — the catalog snapshot the dedup order feeds.
