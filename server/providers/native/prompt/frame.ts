// Shared <system-reminder> framing for durable sourced context messages
// (workspace instructions and the skill catalog). A literal closing tag in the
// body is escaped so the frame's own closing tag stays unambiguous.

export const SYSTEM_REMINDER_OPEN = '<system-reminder>'
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>'

export function escapeReminderBody(body: string): string {
  return body.replaceAll(SYSTEM_REMINDER_CLOSE, '<\\/system-reminder>')
}

/** Wrap one or more body parts (joined by a blank line) in a reminder frame. */
export function systemReminderFrame(...parts: readonly string[]): string {
  return `${SYSTEM_REMINDER_OPEN}\n${escapeReminderBody(parts.join('\n\n'))}\n${SYSTEM_REMINDER_CLOSE}`
}
