# Agent Note: Remove the Side Chat feature

Status: implemented

## Problem

Side Chat shipped as an ephemeral forked conversation with its own composer, page, lifecycle, persistence fields, system prompt and fork-boundary history filter. In practice it duplicated the main Chat surface while carrying a second session model, a second composer, abandoned-session GC, a dedicated side-panel page and an inherited-prefix boundary through history reads, search and resume. Users found the feature low-value relative to that maintenance surface.

## Decision

Remove Side Chat end to end:

- Delete the `SideChatDrawer` component, its tests, the `onSideChat` menu entry and the collapsed expand tab.
- Remove the `POST /sessions/:id/side-chat` route and `SessionManager.createSideChat()`.
- Remove `parentId` / `forkBoundaryUuid` from `SessionMeta` and `SessionInfo`, and remove the `SIDE_DEVELOPER_INSTRUCTIONS` prompt plus its resume/clear/native-provider re-injection.
- Remove the `afterUuid` fork-boundary filter from the history readers (`history-reader.ts`, `jsonl-cache.ts`, the native session-log reader and the provider interface), including the `boundary-not-found` read status.
- Remove the `side-chat` side-panel page and its slot, i18n copy, styles and design-language registry entry.
- Keep generic capabilities that other surfaces still use: fork/discard pre-seeding, transcript sidecars, `emptyStateContent`, the `streamingContent` snapshot field and the shared composer components.

## Alternatives considered

**Keep Side Chat but redesign its page and composer.** The earlier proposal to remove the docked header buttons and restyle the input to match the main composer would have preserved the second session lifecycle, ephemeral cleanup and fork-boundary history plumbing while making the surface look more like the main chat. The feature's remaining value did not justify maintaining that machinery.

**Hide the entry points and leave the server/session plumbing.** Removing only the menu and page would leave an unauthenticated-by-UI create route, orphaned session metadata and history-boundary reads that no producer sets. Dead lifecycle code would drift and keep costing test maintenance.

## Consequences

- One session model remains for chat: no ephemeral forks, no abandoned-side-chat GC, no side-chat page or drawer, and no separate side-chat composer.
- `SessionMeta` / `SessionInfo` lose `parentId` and `forkBoundaryUuid`; legacy persisted records with those keys parse and ignore them.
- History readers no longer accept `afterUuid`; fork and resume keep their existing transcript seeding and reconcile paths.
- The side-panel page list and `+` menu drop the Side chat entry.
- This supersedes the Side Chat parts of the [single-session group with side panel](../architecture/2026-12-07-single-session-group-with-side-panel.md) note.
