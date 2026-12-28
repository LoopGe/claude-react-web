// Shared source for the silent-update banner's installer strings.
//
// The installer runs before the app exists, so the banner copy lives in
// desktop/installer/installer.nsh as NSIS LangStrings with numeric LCIDs (the
// same form electron-builder uses in its generated messages.nsh). The locale
// gate (scripts/verify-installer-locales.mjs) and the preview script both read
// through this module so the LCID mapping and parser cannot drift apart.

/** Installer language name → numeric LangString LCID. */
export const INSTALLER_LCID_OF = { en_US: 1033, zh_CN: 2052 }

/**
 * Parse `LangString INSTALLER_UPDATE_WAIT <lcid> "<text>"` declarations.
 * @param {string} source - contents of desktop/installer/installer.nsh
 * @returns {{ entries: Map<number, string>, duplicates: number[] }}
 */
export function parseUpdateWaitLangStrings(source) {
  const entries = new Map()
  const duplicates = []
  const pattern = /^\s*LangString\s+INSTALLER_UPDATE_WAIT\s+(\d+)\s+"([^"]*)"\s*$/gm
  for (const match of source.matchAll(pattern)) {
    const lcid = Number(match[1])
    if (entries.has(lcid)) duplicates.push(lcid)
    entries.set(lcid, match[2].trim())
  }
  return { entries, duplicates }
}
