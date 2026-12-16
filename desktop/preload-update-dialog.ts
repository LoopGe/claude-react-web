// Preload for the desktop update dialog window — deliberately narrow.
//
// The dialog document gets exactly three calls: read the current view,
// report the pressed answer, and subscribe to view changes. It never sees
// the app bridge (`__CRW_DESKTOP__`), Node, or the host process; the main
// process validates ownership and the revision fence on every call.

import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import {
  UPDATE_DIALOG_CHANGED_CHANNEL,
  UPDATE_DIALOG_RESPOND_CHANNEL,
  UPDATE_DIALOG_STATUS_CHANNEL,
  type UpdateDialogAnswer,
  type UpdateDialogBridge,
  type UpdateDialogView,
} from '../shared/update-dialog-bridge.js'

const bridge: UpdateDialogBridge = {
  status() {
    return ipcRenderer.invoke(UPDATE_DIALOG_STATUS_CHANNEL) as Promise<UpdateDialogView | null>
  },

  respond(revision: number, answer: UpdateDialogAnswer) {
    return ipcRenderer.invoke(UPDATE_DIALOG_RESPOND_CHANNEL, revision, answer) as Promise<void>
  },

  onChanged(handler: (view: UpdateDialogView | null) => void) {
    const listener = (_ev: IpcRendererEvent, view: UpdateDialogView | null) => handler(view)
    ipcRenderer.on(UPDATE_DIALOG_CHANGED_CHANNEL, listener)
    return () => ipcRenderer.off(UPDATE_DIALOG_CHANGED_CHANNEL, listener)
  },
}

contextBridge.exposeInMainWorld('__CRW_UPDATE_DIALOG__', bridge)
