import ansicolor from 'ansicolor'

/** Plain text of an ANSI-coded terminal body — the form to copy or preview. */
export function stripAnsi(text: string): string {
  return ansicolor.strip(text)
}