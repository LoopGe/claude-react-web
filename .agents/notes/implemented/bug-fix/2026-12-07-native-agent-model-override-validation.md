# Agent Note: Native Agent model overrides must name a session-available model

Status: implemented

## Problem

The native Agent tool accepted any caller-supplied `model` string and forwarded
it verbatim as the nested request's `model`:

```ts
const requestedModel = typeof input.model === 'string' && input.model.trim() ? input.model : undefined
const nestedModel = requestedModel ?? profile?.model ?? deps.model()
```

The omission path correctly inherits the agent definition or session model, but
an explicit override was never checked against the models the session actually
advertises. On a non-Claude gateway, a model that fills the override from
Claude-centric training (the superpowers `subagent-driven-development` skill
says "Always specify the model explicitly", and the model picked the alias
`sonnet`) sends a model id the gateway does not serve. The failure surfaced as a
raw 401 "模型不存在" from the Messages API, and the model had no way to learn
the valid ids.

## Decision

`AgentToolDeps.availableModels` is a live getter wired to
`NativeSession.advertisedModels()` in `native-session.ts` — the single
resolution (`opts.profile?.modelList ?? ports.config.modelList`) that
`supportedModels()` also reads, so the picker report and the override check
cannot drift. When the caller supplies a non-blank `model`, the tool checks
membership before any descriptor append, permission request, or stream. A value
outside the list returns a soft error tool result that names the valid ids and
tells the model to omit `model` to inherit the agent definition's model or the
session model (the actual fallback order). An empty list disables the check:
there is no declared set to validate against.

## Alternatives considered

**Alias mapping (`sonnet` → a configured model).** Rejected: on a gateway the
app cannot know which configured model is the intended "standard" tier, and a
silent remap would send a request the caller never asked for. There is no
truthful mapping to synthesize.

**Silent fallback to the session model.** Rejected: it hides a bad override and
turns an explicit caller decision into an implicit one. The soft error keeps the
decision visible and lets the model re-plan from the valid set.

**No validation (report the gateway 401).** Rejected: it is exactly the defect
being fixed. The gateway error neither names the valid set nor tells the model
how to recover, and on non-Claude gateways the model's training prior keeps
producing aliases such as `sonnet`.

**Validating the agent definition's `model` field here too.** Deferred: that is
user-authored configuration, not a model-emitted argument, and a bad value is a
settings problem. The explicit override is the unreliable source this check
targets.

## Consequences

- A model-emitted alias or hallucinated id on a non-Claude gateway now costs one
  tool call and a corrective result instead of a 401 on the nested request.
- A legitimate gateway model that is not in the configured `modelList` is also
  rejected. This is deliberate: the picker and the wire share that list, so an
  id the UI cannot offer is not a supported session model. Adding it to the
  profile is the supported path. The current session model is subject to the
  same rule: naming it explicitly is rejected when it is absent from the list,
  although omitting the override still uses it.
- The check is caller-override only; the agent definition's `model` and the
  session fallback are not validated. Agent definitions remain a configuration
  surface with the same gateway-failure behavior as before.
- `subagent.test.ts` pins the rejection (soft error, zero stream calls, no
  descriptor append), the empty-list bypass, and the accepted override path.