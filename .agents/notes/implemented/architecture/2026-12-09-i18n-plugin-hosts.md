# Agent Note: i18n — runtime plugin hosts and the error boundary

Status: implemented

## Problem

Three runtime plugin surfaces were next: `PluginCommandResultHost` 6,
`PluginPanelHost` 4 and `PluginSurfaceBoundary` 3 — 13 strings.

1. **Command results have fallback titles and action labels.**
   `result.title` is plugin data; the fallback aria (`Plugin result` / `Plugin
   dialog`) and the Retry/Close buttons are host copy.
2. **A missing panel has a full sentence with two ids.**
   `Plugin {pluginId} declares panel {panelId}, but its client bundle did not
   register a surface.` The old JSX bolded/coded the ids.
3. **The error boundary is a class component.** Hooks cannot live in it, and
   the ambient translator is reserved for surfaces above `LocaleProvider`.

## Decision

1. **Runtime copy joins `pluginCenter.runtime.*`.** Four keys:
   `missingPanel`, `crashed`, `resultAria`, `dialogAria`. The plugin-center
   namespace already owns plugin vocabulary; a new namespace for four keys
   would be overhead.
2. **Common verbs stay in `common`.** Retry and Close reuse `action.retry` /
   `action.close`.
3. **The missing-panel sentence is one key with `{pluginId}` and `{panelId}`.**
   The ids lose their `<strong>`/`<code>` styling, but the sentence stays
   translatable as a whole; splitting around markup would fix the ids in one
   word order.
4. **The boundary gets a functional shell.** `PluginSurfaceBoundary` is now a
   function that binds `useT('pluginCenter')` and renders
   `PluginSurfaceBoundaryImpl` (the class) with `t` as a prop. The class keeps
   its `getDerivedStateFromError`/`componentDidCatch` lifecycle and receives a
   fresh `t` when the locale changes.

## Alternatives considered

- **Using the ambient `tt()` inside the class boundary.** Rejected: the gate
  restricts ambient translation to surfaces above `LocaleProvider`
  (`error-capture-boundary`), and the boundary renders inside the app tree.
- **Passing `t` down from every PluginSurfaceBoundary call site.** Rejected:
  the wrapper keeps the public component hook-free at call sites and the class
  unchanged in behaviour.
- **Splitting the missing-panel sentence around `<strong>`/`<code>`.**
  Rejected: the ids would land at fixed positions and break zh word order; the
  sentence is short enough to keep as one key.

## Consequences

- Baseline tightens **115 → 102 strings / 49 → 46 files**; all three files are
  at 0.
- Tests pin `Invoke`, `Close`, `Composer`, `Confirm`, `Retry`, `Close panel`
  and `Dismiss Info`; English values are unchanged.
- The error boundary still catches render errors only; its retry action and
  crash sentence now follow the active locale.
- `PluginCommandResultHost`'s fallback titles remain data-driven when the
  plugin supplies a title; only the empty fallback is keyed.