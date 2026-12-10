import { useAppShowToBottom, type AppShowToBottomProps } from './useAppShowToBottom'

/** Focused composition used by App-level integration tests. */
export function AppShowToBottom(props: AppShowToBottomProps): null {
  useAppShowToBottom(props)
  return null
}
