import { createContext, useContext } from 'react'

/** True while a ToolCard renders inside a Work Run timeline body. The flat
 *  timeline presentation uses it to opt into the opencode-style shell detail
 *  layout (full command above, result below) without changing tool cards
 *  anywhere else in the transcript. */
export const WorkRunToolContext = createContext(false)

export function useInWorkRunTool(): boolean {
  return useContext(WorkRunToolContext)
}
