// Synthesized notification sounds (WebAudio, no audio assets).
//
// Why WebAudio instead of an audio file:
//   - nothing to ship / license, and the same code runs in the browser and
//     the Electron renderer (both load the built client);
//   - a notification accent is a couple of oscillator tones, which is all a
//     chime needs.
//
// Autoplay policy: browsers refuse to start / resume an AudioContext without
// a user gesture. `installNotificationAudioUnlock()` wires capture-phase
// pointerdown / keydown listeners that create or resume the shared context on
// the first interaction; after that `playNotificationSound()` can sound at
// any time (e.g. a turn finishing while the window is in the background).
// Electron's autoplay policy is relaxed, so its first play creates a running
// context on its own. A play attempted while the context is still suspended
// is dropped (resume is kicked off, but the chime is not scheduled against a
// frozen clock — it would otherwise all play at once on the next gesture).
//
// Sounds:
//   - 'turn-complete' — a gentle rising two-note chime (E5 → A5).
//   - 'attention'     — a more insistent double ping (A5, A5), for permission
//                       requests / questions / plan reviews.
// Each kind is throttled independently (350 ms): a burst of completions
// collapses into one chime, while a permission request is never swallowed by
// a completion that chimed a moment earlier.

export type NotificationSoundKind = 'turn-complete' | 'attention'

/** Minimum gap between sounded chimes of the SAME kind. */
const MIN_PLAY_INTERVAL_MS = 350

interface NotificationSoundState {
  ctx: AudioContext | null
  lastPlayedAt: Record<NotificationSoundKind, number>
}

const state: NotificationSoundState = {
  ctx: null,
  // -Infinity so the first chime is never throttled regardless of the clock's
  // starting value (performance.now() can be small in a fresh renderer/test).
  lastPlayedAt: { 'turn-complete': Number.NEGATIVE_INFINITY, attention: Number.NEGATIVE_INFINITY },
}

function audioContextAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.AudioContext !== 'undefined'
}

function ensureAudioContext(): AudioContext | null {
  if (state.ctx) return state.ctx
  if (!audioContextAvailable()) return null
  state.ctx = new window.AudioContext()
  return state.ctx
}

function unlockNotificationAudio(): void {
  const ctx = ensureAudioContext()
  if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => {})
}

/** Listen for user gestures and unlock the shared AudioContext. Returns a
 *  cleanup that removes the listeners (the owning hook calls it when the
 *  sound preference is turned off or the hook unmounts). No-ops when the
 *  environment has no AudioContext. */
export function installNotificationAudioUnlock(): () => void {
  if (!audioContextAvailable()) return () => {}
  const unlock = () => unlockNotificationAudio()
  // Capture phase so a click that opens a menu / selects a session still
  // counts as a gesture before the target handler runs.
  window.addEventListener('pointerdown', unlock, true)
  window.addEventListener('keydown', unlock, true)
  return () => {
    window.removeEventListener('pointerdown', unlock, true)
    window.removeEventListener('keydown', unlock, true)
  }
}

interface ToneSpec {
  freq: number
  /** Seconds after the shared base time the note starts. */
  offset: number
  /** Seconds the note rings. */
  duration: number
  /** Peak linear gain — kept low so the chime reads as a soft accent. */
  peak: number
}

const SOUND_SPECS: Record<NotificationSoundKind, readonly ToneSpec[]> = {
  'turn-complete': [
    { freq: 659.25, offset: 0, duration: 0.16, peak: 0.08 }, // E5
    { freq: 880, offset: 0.12, duration: 0.22, peak: 0.08 }, // A5
  ],
  attention: [
    { freq: 880, offset: 0, duration: 0.14, peak: 0.09 }, // A5
    { freq: 880, offset: 0.18, duration: 0.18, peak: 0.09 }, // A5
  ],
}

function scheduleTone(ctx: AudioContext, tone: ToneSpec, startAt: number): void {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(tone.freq, startAt)
  const end = startAt + tone.duration
  // exponential ramps cannot touch 0 — bookend with a tiny floor instead.
  gain.gain.setValueAtTime(0.0001, startAt)
  gain.gain.exponentialRampToValueAtTime(tone.peak, startAt + 0.015)
  gain.gain.exponentialRampToValueAtTime(0.0001, end)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(startAt)
  osc.stop(end + 0.02)
}

/** Play a synthesized notification sound. Returns true when the chime was
 *  scheduled, false when it was suppressed (no running AudioContext /
 *  throttled). */
export function playNotificationSound(kind: NotificationSoundKind): boolean {
  const ctx = ensureAudioContext()
  if (!ctx) return false
  if (ctx.state !== 'running') {
    // Not unlocked yet (no user gesture in a browser): queueing notes now
    // would play them all at once on the next click. Try to unlock for next
    // time and drop this one.
    void ctx.resume().catch(() => {})
    return false
  }
  // Monotonic clock: a wall-clock adjustment must not freeze the throttle.
  const now = performance.now()
  if (now - state.lastPlayedAt[kind] < MIN_PLAY_INTERVAL_MS) return false
  state.lastPlayedAt[kind] = now
  const base = ctx.currentTime
  for (const tone of SOUND_SPECS[kind]) scheduleTone(ctx, tone, base + tone.offset)
  return true
}
