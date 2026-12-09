// Global renderer for plugin Popover/Dialog command results.
//
// Mounted once at the App root. Subscribes to the commandResults store and
// renders each active result:
//   - Popover: positioned at the invocation anchor (the message element the
//     user gestured at). If the anchor is gone (message virtualised out +
//     TTL expired, or no anchor was provided), it degrades to a centered
//     dialog so the content isn't lost.
//   - Dialog: centered modal with action buttons.
// Notifications don't reach here (they fire toasts directly in
// usePluginCommands).

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { commandResults, type ActiveResult } from './result-store'
import { invocationAnchors } from './invocation-anchor-store'
import { usePluginCommands } from './usePluginCommands'
import { Markdown } from '../components/Markdown'
import { ENTER_TRANSITION, EXIT_TRANSITION, useMotionTransition, usePopoverMotion } from '../utils/transitions'
import type { PluginCommandResult, PluginResultContent } from '../../shared/app-plugins/command-result.js'
import { clamp } from '../utils/clamp'
import { useT } from '../i18n/useT'

export function PluginCommandResultHost() {
  const results = useSyncExternalStore(commandResults.subscribe, commandResults.snapshot, commandResults.snapshot)
  const { execute } = usePluginCommands()
  return (
    <AnimatePresence>
      {results.map((r) => (
        <ResultCard key={r.id} entry={r} execute={execute} />
      ))}
    </AnimatePresence>
  )
}

const ResultCard = memo(function ResultCard({ entry, execute }: { entry: ActiveResult; execute: (opts: never) => void }) {
  if (entry.result.type === 'dialog') {
    return <PluginDialog entry={entry} execute={execute} />
  }
  return <PluginPopover entry={entry} execute={execute} />
})

function PluginPopover({ entry, execute }: { entry: ActiveResult; execute: (opts: never) => void }) {
  const result = entry.result as Extract<PluginCommandResult, { type: 'popover' }>
  const t = useT('pluginCenter')
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const [degraded, setDegraded] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const { popover } = usePopoverMotion()

  // Resolve the anchor on mount AND re-resolve on scroll/resize so the
  // popover tracks the message element as it moves (the anchor store
  // recomputes from the live element). Degrade to a centered card if the
  // anchor is gone.
  useLayoutEffect(() => {
    const reposition = () => {
      const anchor = invocationAnchors.resolve(entry.id)
      if (!anchor) {
        // measured-layout: degrade when anchor missing
        setDegraded(true)
        setPos(null)
        return
      }
      setDegraded(false)
      const el = ref.current
      const w = el?.offsetWidth ?? 320
      const h = el?.offsetHeight ?? 160
      const x = clamp(anchor.rect.left, 8, window.innerWidth - w - 8)
      const y = clamp(anchor.rect.bottom + 6, 8, window.innerHeight - h - 8)
      // measured-layout: follow anchor on scroll/resize
      setPos({ x, y })
    }
    reposition()
    // Capture-phase scroll so nested scroll containers (Virtuoso) also trigger.
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
  }, [entry.id])

  const dismiss = () => commandResults.dismiss(entry.id)
  const dismissible = result.dismissible !== false
  const isLoading = entry.id.startsWith('loading-')
  const isPresent = useIsPresent()
  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    dismissOnPolicy: dismissible,
    getContainer: () => ref.current,
    onDismiss: dismiss,
    onEscape: dismiss,
    canCloseOnEscape: () => dismissible,
  })
  useOutsideMouseDown({ ref, onClose: dismiss, surfaceId, active: dismissible })

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      <motion.div
      ref={ref}
      className="plugin-popover"
      style={pos ? { left: pos.x, top: pos.y } : { left: '50%', top: '40%', transform: 'translateX(-50%)' }}
      data-degraded={degraded ? 'true' : undefined}
      data-loading={isLoading ? 'true' : undefined}
      initial={popover.initial}
      animate={popover.animate}
      exit={popover.exit}
      role="dialog"
      aria-label={result.title ?? t('runtime.resultAria')}
    >
      {result.title && <div className="plugin-popover-title">{result.title}</div>}
      <div className="plugin-popover-body">{renderContent(result.content)}</div>
      <div className="plugin-popover-actions">
        {entry.retry && (
          <button
            className="btn plugin-popover-retry"
            onClick={() => {
              if (entry.retry) {
                commandResults.dismiss(entry.id)
                void execute({
                  pluginId: entry.retry.pluginId,
                  commandId: entry.retry.commandId,
                  context: { ...(entry.retry.context as Record<string, unknown>), _skipCache: true } as never,
                  anchor: entry.retry.anchor,
                } as never)
              }
            }}
          >
            {t('action.retry')}
          </button>
        )}
        {dismissible && (
          <button className="btn plugin-popover-close" onClick={dismiss} aria-label={t('action.close')}>{t('action.close')}</button>
        )}
      </div>
      </motion.div>
    </FloatingSurfaceProvider>
  )
}

function PluginDialog({ entry, execute }: { entry: ActiveResult; execute: (opts: never) => void }) {
  const result = entry.result as Extract<PluginCommandResult, { type: 'dialog' }>
  const t = useT('pluginCenter')
  const enterT = useMotionTransition(ENTER_TRANSITION)
  const exitT = useMotionTransition(EXIT_TRANSITION)
  const rootRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null)
  const restoreFocusRef = useRef(false)
  const isPresent = useIsPresent()
  const dismissFromPolicy = useCallback(() => commandResults.dismiss(entry.id), [entry.id])
  const dismiss = useCallback(() => {
    restoreFocusRef.current = rootRef.current?.contains(document.activeElement) ?? false
    dismissFromPolicy()
  }, [dismissFromPolicy])
  const runAction = (actionId: string) => {
    if (!isPresent) return
    dismiss()
    if (entry.retry) {
      void execute({
        ...entry.retry,
        context: { ...(entry.retry.context as Record<string, unknown>), actionId } as never,
      } as never)
    }
  }
  const { surfaceId } = useFloatingSurface({
    kind: 'dialog',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    getContainer: () => rootRef.current,
    onDismiss: dismissFromPolicy,
    onEscape: dismiss,
  })
  useFocusTrap(rootRef, { restoreFocus: false, active: isPresent })
  useEffect(() => {
    if (isPresent || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    const returnTo = returnFocusRef.current
    if (returnTo?.isConnected) returnTo.focus({ preventScroll: true })
  }, [isPresent])
  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      <div ref={rootRef} className="plugin-dialog-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) dismiss() }}>
      <motion.div
        className="plugin-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={result.title ?? t('runtime.dialogAria')}
        initial={{ opacity: 0, scale: 0.98, transition: enterT }}
        animate={{ opacity: 1, scale: 1, transition: enterT }}
        exit={{ opacity: 0, scale: 0.98, transition: exitT }}
      >
        {result.title && <div className="plugin-dialog-title">{result.title}</div>}
        <div className="plugin-dialog-body">{renderContent(result.content)}</div>
        <div className="plugin-dialog-actions">
          {(result.actions ?? []).map((a) => (
            <button
              key={a.id}
              className={`btn ${a.style === 'primary' ? 'btn-primary' : a.style === 'danger' ? 'btn-danger' : ''}`}
              disabled={!isPresent}
              onClick={() => runAction(a.id)}
            >
              {a.label}
            </button>
          ))}
          {(result.actions ?? []).length === 0 && <button className="btn" disabled={!isPresent} onClick={dismiss}>{t('action.close')}</button>}
        </div>
      </motion.div>
      </div>
    </FloatingSurfaceProvider>
  )
}

function renderContent(content: PluginResultContent | undefined) {
  if (!content) return null
  if (content.kind === 'text') return <div className="plugin-content-text">{content.text}</div>
  if (content.kind === 'markdown') return <Markdown text={content.markdown} />
  return (
    <dl className="plugin-content-kv">
      {content.items.map((it, i) => (
        <div key={i}><dt>{it.key}</dt><dd>{it.value}</dd></div>
      ))}
    </dl>
  )
}
