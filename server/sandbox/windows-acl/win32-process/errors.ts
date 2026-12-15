/** Win32 call failures for the vendored process/ACL primitives. */

export const WIN32_ERROR = 'WIN32_ERROR'

export class Win32Error extends Error {
  readonly code = WIN32_ERROR
  readonly api: string
  readonly win32Code: number

  constructor(api: string, win32Code: number, detail?: string) {
    super(`${api} failed (Win32 ${win32Code})${detail === undefined ? '' : `: ${detail}`}`)
    this.name = 'Win32Error'
    this.api = api
    this.win32Code = win32Code
  }
}
