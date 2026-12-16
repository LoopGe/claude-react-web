// Shared contract for the desktop update dialog window.
//
// The dialog is its own frameless BrowserWindow loading
// crw://app/update-dialog.html with a dedicated narrow preload. It has
// exactly one job: the download-complete install confirmation. Everything
// before that (discovery, download) lives on the resident update button in
// the app's brand row — this dialog never pops on discovery. The main
// process owns every displayed string (localized through the shared
// dictionaries); the renderer only paints the published view and reports
// which button was pressed. The revision fence rejects a response composed
// against an older view — closing or replacing a dialog can never grant an
// action the user did not see.

/** Renderer → main (invoke): pull the current view (initial load). */
export const UPDATE_DIALOG_STATUS_CHANNEL = 'crw:update-dialog-status'
/** Main → renderer (push): the view changed. */
export const UPDATE_DIALOG_CHANGED_CHANNEL = 'crw:update-dialog-changed'
/** Renderer → main (invoke): the pressed answer for a given revision. */
export const UPDATE_DIALOG_RESPOND_CHANNEL = 'crw:update-dialog-respond'

/** `restart` is the install button; `close` covers ✕, Esc, and dismissal
 *  (all "later" — the downloaded update still installs on quit). */
export type UpdateDialogAnswer = 'restart' | 'close'

const ANSWERS: readonly UpdateDialogAnswer[] = ['restart', 'close']

export function isUpdateDialogAnswer(value: unknown): value is UpdateDialogAnswer {
  return typeof value === 'string' && (ANSWERS as readonly string[]).includes(value)
}

export interface UpdateDialogButton {
  readonly answer: UpdateDialogAnswer
  /** Localized by the main process; the renderer never composes copy. */
  readonly label: string
  readonly primary?: boolean
}

/** Everything the dialog window paints. Main-owned and pre-localized. */
export interface UpdateDialogView {
  /** Fences responses: an answer against an older revision is rejected. */
  readonly revision: number
  readonly title: string
  /** Blank-line-separated paragraphs; the renderer splits on \n\n. */
  readonly detail: string
  readonly buttons: readonly UpdateDialogButton[]
  /** aria-label of the ✕ close control. */
  readonly closeLabel: string
}

/** The surface the dialog preload exposes on `window.__CRW_UPDATE_DIALOG__`. */
export interface UpdateDialogBridge {
  status(): Promise<UpdateDialogView | null>
  respond(revision: number, answer: UpdateDialogAnswer): Promise<void>
  /** Subscribe to published view changes. Returns an unsubscribe fn. */
  onChanged(handler: (view: UpdateDialogView | null) => void): () => void
}
