// Translate plugin — runtime v2 service module (in-process).
//
// Runtime v2 contract: this module is dynamically imported by the host and
// `activate(ctx)` registers a handler per manifest command. There is no stdio
// JSON-RPC loop and no child process; the host adapters behind `ctx` already
// enforce the same permission grants v1 enforced over the wire.
//
// The translation flow itself lives in ./translate.mjs (pure, unit-tested).
// That module still speaks `callHost(method, params)` — it predates runtime
// v2 and is deliberately left alone — so `hostCaller(ctx)` adapts the two
// methods it uses onto `ctx.storage` / `ctx.ai`.

import { translate } from './translate.mjs'

export const TARGET_KEY = 'translator.claude-react-web.target'
export const MODEL_KEY = 'translator.claude-react-web.model'
export const CACHE_KEY = 'translator.claude-react-web.cache'

/** Adapt the legacy `callHost(method, params)` shape onto a runtime-v2 ctx.
 *  Only the methods translate.mjs actually calls are implemented: an unknown
 *  method is a programming error in the plugin, not a host failure. */
export function hostCaller(ctx) {
  return async (method, params) => {
    switch (method) {
      case 'storage.get':
        return ctx.storage.get(params.scope, params.key)
      case 'storage.set':
        return ctx.storage.set(params.scope, params.key, params.value)
      case 'ai.request':
        return ctx.ai.request(params)
      default:
        throw new Error(`unsupported host method '${method}'`)
    }
  }
}

/** Build the handler for `translator.claude-react-web.translate`.
 *
 *  Command id note: the manifest keeps the v1 fully-qualified id (the host
 *  registry and context menus key on it), while runtime v2 registrations are
 *  local slugs — the manager strips `<pluginId>.` before lookup. */
export function createTranslateHandler(ctx) {
  return async (context) => {
    const cfg = await ctx.config.get()
    const text = context?.selection?.text ?? ''
    const target = cfg[TARGET_KEY] || 'zh-CN'
    const cacheEnabled = cfg[CACHE_KEY] !== false
    // `_skipCache` is the host's Retry affordance (Popover Retry re-runs the
    // command with it set): re-ask the model instead of replaying the answer
    // the user rejected, but still refresh the cached entry. It is not part of
    // the typed command context.
    const skipCacheRead = !!context?._skipCache
    const useCache = cacheEnabled
    const model = cfg[MODEL_KEY] || undefined
    return translate({
      invocationId: context?.invocationId,
      text,
      target,
      useCache,
      skipCacheRead,
      model,
      // The command's context carries the session it was invoked from; passing
      // it along makes the host's ai.request spend THAT session's profile.
      sessionId: context?.sessionId,
      callHost: hostCaller(ctx),
    })
  }
}

export default {
  activate(ctx) {
    ctx.commands.register('translate', createTranslateHandler(ctx))
  },
  deactivate() {
    // Nothing to release: the runtime drops the handler table on teardown and
    // there is no subprocess, socket, or timer.
  },
}
