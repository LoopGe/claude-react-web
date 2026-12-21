// SessionServices assembly and handle replacement for SessionManager.
//
// Keeps the three host-wired interaction callbacks (canUseTool / onElicitation /
// onUserDialog) and provider handle binding in one place so spawn, auto-resume
// and in-place respawn cannot drift on callback storage or dialog-kind pairing.

import type { CanUseTool, Options } from '../shared/sdk-shapes/index.js'
import { SUPPORTED_DIALOG_KINDS } from '../shared/user-dialog.js'
import type { DialogBroker } from './user-dialog-broker.js'
import type { ElicitationBroker } from './elicitation-broker.js'
import type { BrokerCanUseTool, PermissionBroker } from './permission-broker.js'
import type { ProviderSessionHandle } from './providers/types.js'
import {
  createSessionServices,
  type PermissionRequestSnapshot,
  type Session,
  type SessionServices,
} from './session-types.js'

/** Callbacks supplied to spawn() that participate in SessionServices wiring. */
export type SessionInteractionOptions = Pick<
  Options,
  'canUseTool' | 'onElicitation' | 'onUserDialog' | 'supportedDialogKinds'
>

/** Structural option target accepted by resume/respawn builders. */
export interface SessionInteractionTarget {
  canUseTool?: unknown
  onElicitation?: unknown
  onUserDialog?: unknown
  supportedDialogKinds?: string[]
}

export interface SessionServiceWiringDeps {
  permBroker: Pick<PermissionBroker, 'buildCanUseTool'>
  elicitBroker: Pick<ElicitationBroker, 'buildOnElicitation'>
  dialogBroker: Pick<DialogBroker, 'buildOnUserDialog'>
  wrapCanUseTool: (session: Session, canUseTool: BrokerCanUseTool) => CanUseTool
  onPermissionRequest: (session: Session, snapshot: PermissionRequestSnapshot) => void
  onPermissionPendingChanged: (session: Session) => void
  onElicitationPendingChanged: (session: Session) => void
  onDialogPendingChanged: (session: Session) => void
}

/** Placeholder services for spawn before provider.createSession() returns the
 *  handle. Broker closures capture the Session and only read services on use;
 *  bindSessionHandle() runs before publication, so the placeholder never
 *  reaches the live map. */
export function createPendingSessionServices(): SessionServices {
  return createSessionServices(undefined as unknown as ProviderSessionHandle)
}

/** Resolve the spawn-time interaction callbacks, store them on Session.services
 *  and mirror them onto the spawn options the provider receives. */
export function wireSpawnSessionInteractions(
  session: Session,
  opts: SessionInteractionOptions,
  deps: SessionServiceWiringDeps,
): void {
  if (!opts.canUseTool) {
    const broker = deps.permBroker.buildCanUseTool(
      session,
      deps.onPermissionRequest,
      deps.onPermissionPendingChanged,
    )
    // The snapshot barrier rides the same callback: it runs before the broker
    // resolves, so the first tool of a turn cannot outrun the turn-start
    // snapshot or its own before-copy.
    const canUseTool = deps.wrapCanUseTool(session, broker)
    session.services.canUseTool = canUseTool
    opts.canUseTool = canUseTool
  } else {
    session.services.canUseTool = opts.canUseTool
  }

  if (!opts.onElicitation) {
    const onElicitation = deps.elicitBroker.buildOnElicitation(
      session,
      undefined,
      deps.onElicitationPendingChanged,
    )
    session.services.onElicitation = onElicitation
    opts.onElicitation = onElicitation
  } else {
    session.services.onElicitation = opts.onElicitation
  }

  if (!opts.onUserDialog) {
    const onUserDialog = deps.dialogBroker.buildOnUserDialog(
      session,
      undefined,
      deps.onDialogPendingChanged,
    )
    session.services.onUserDialog = onUserDialog
    opts.onUserDialog = onUserDialog
    // Atomic pair: non-empty dialog kinds without a callback make the SDK
    // spawn throw; a callback without kinds is dead because the CLI fails
    // closed. Only the manager-built dialog path owns this declaration.
    opts.supportedDialogKinds = [...SUPPORTED_DIALOG_KINDS]
  } else {
    session.services.onUserDialog = opts.onUserDialog
  }
}

/** Re-apply an existing session's stored interaction callbacks onto a resume
 *  or respawn option payload. */
export function applyStoredSessionInteractions(
  session: Session,
  target: SessionInteractionTarget,
): void {
  const { canUseTool, onElicitation, onUserDialog } = session.services
  if (canUseTool) target.canUseTool = canUseTool
  if (onElicitation) target.onElicitation = onElicitation
  if (onUserDialog) {
    target.onUserDialog = onUserDialog
    target.supportedDialogKinds = [...SUPPORTED_DIALOG_KINDS]
  }
}

/** Bind or replace the provider handle in one place (spawn and respawn). */
export function bindSessionHandle(session: Session, handle: ProviderSessionHandle): void {
  session.services.handle = handle
}
