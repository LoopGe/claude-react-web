// Turn-tail delivery cards read the per-turn Present map once at MessageList;
// result rows only look up their own turn by uuid.
import { createContext, useContext } from 'react'
import type { PresentedFile } from '../../../shared/present'

export type TurnDeliveriesMap = ReadonlyMap<string, readonly PresentedFile[]>

const EMPTY_TURN_DELIVERIES: TurnDeliveriesMap = new Map()
const TurnDeliveriesContext = createContext<TurnDeliveriesMap>(EMPTY_TURN_DELIVERIES)
const EMPTY_FILES: readonly PresentedFile[] = []

export const TurnDeliveriesProvider = TurnDeliveriesContext.Provider

export function useTurnDeliveries(resultUuid: string): readonly PresentedFile[] {
  return useContext(TurnDeliveriesContext).get(resultUuid) ?? EMPTY_FILES
}
