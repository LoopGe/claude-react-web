/* eslint-disable react-refresh/only-export-components -- policy + context intentionally colocated; this module is not a component-only fast-refresh boundary. */
// The client-side transcript presentation policy derived from the persisted
// Transcript detail setting. One object so every row consumer (Work Run,
// ToolGroupCard, ThinkingBody) reads the same mode.

import { createContext, useContext, type ReactNode } from 'react'
import type { TranscriptDetailMode } from '../../../shared/transcript-detail'
import type { WorkRunPresentation } from './work-run'

export interface TranscriptPresentation {
  readonly mode: TranscriptDetailMode
  readonly workRun: WorkRunPresentation
  readonly toolGroups: {
    readonly grouping: 'grouped' | 'flat'
    readonly settled: 'collapsed' | 'auto' | 'open'
    readonly settleHoldMs: number
  }
  readonly thinking: {
    readonly settled: 'collapsed' | 'open'
    readonly preview: boolean
  }
}

const FLAT_WORK_RUN: WorkRunPresentation = {
  workRun: 'flat',
  intermediateReplies: 'visible',
  liveTailRows: 0,
  settleHoldMs: 0,
}

const PRESENTATIONS: Readonly<Record<TranscriptDetailMode, TranscriptPresentation>> = {
  compact: {
    mode: 'compact',
    workRun: {
      workRun: 'collapsed',
      intermediateReplies: 'fold',
      liveTailRows: 3,
      settleHoldMs: 0,
    },
    toolGroups: { grouping: 'grouped', settled: 'collapsed', settleHoldMs: 0 },
    thinking: { settled: 'collapsed', preview: false },
  },
  standard: {
    mode: 'standard',
    workRun: {
      workRun: 'auto',
      intermediateReplies: 'visible',
      liveTailRows: 5,
      settleHoldMs: 1200,
    },
    toolGroups: { grouping: 'grouped', settled: 'auto', settleHoldMs: 2200 },
    thinking: { settled: 'collapsed', preview: true },
  },
  detailed: {
    mode: 'detailed',
    workRun: {
      workRun: 'open',
      intermediateReplies: 'visible',
      liveTailRows: 5,
      settleHoldMs: 0,
    },
    toolGroups: { grouping: 'grouped', settled: 'open', settleHoldMs: 0 },
    thinking: { settled: 'open', preview: true },
  },
  // The pre-Work-Run transcript: L1 tool groups still fold, L2 never runs.
  classic: {
    mode: 'classic',
    workRun: FLAT_WORK_RUN,
    toolGroups: { grouping: 'grouped', settled: 'auto', settleHoldMs: 2200 },
    thinking: { settled: 'collapsed', preview: true },
  },
  verbose: {
    mode: 'verbose',
    workRun: FLAT_WORK_RUN,
    toolGroups: { grouping: 'flat', settled: 'open', settleHoldMs: 0 },
    thinking: { settled: 'open', preview: true },
  },
}

export function transcriptPresentationFor(mode: TranscriptDetailMode): TranscriptPresentation {
  return PRESENTATIONS[mode]
}

const TranscriptPresentationContext = createContext<TranscriptPresentation>(
  transcriptPresentationFor('standard'),
)

export function TranscriptPresentationProvider({
  value,
  children,
}: {
  value: TranscriptPresentation
  children: ReactNode
}) {
  return (
    <TranscriptPresentationContext.Provider value={value}>
      {children}
    </TranscriptPresentationContext.Provider>
  )
}

export function useTranscriptPresentation(): TranscriptPresentation {
  return useContext(TranscriptPresentationContext)
}