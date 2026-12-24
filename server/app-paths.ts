// Windows App Paths registry reader — the locator that proves where an
// installed executable lives regardless of install directory. Installers
// (VS Code's and Kiro's Inno Setup among them) register
// `HK*\Software\Microsoft\Windows\CurrentVersion\App Paths\<exe>` with the
// full executable path as the default value; ShellExecute / Win+R resolve
// through the same key. A custom-directory install that neither default
// install path covers is therefore still discoverable here.
//
// The boundary is the native win32 addon (`readAppPathValues` in
// native/win32): RegGetValueW with RRF_NOEXPAND and wide strings reads HKCU
// then HKLM in one call, so there is no PowerShell cold start, no console
// code page, and `%VAR%` survives for the TS-side expander. The resolved value
// is quote-stripped, %VAR%-expanded, and verified on disk before it counts as
// a launcher; a missing addon/export or registry failure proves nothing (null).

import { stat } from 'node:fs/promises'
import { expandEnvReferences } from './env-expand.js'
import { nativeWin32, type NativeAppPathValues, type NativeWin32Addon } from './win32-native.js'

/** Raw app-path default values per hive (user hive first). */
export type AppPathsHiveValues = NativeAppPathValues

/** Injectable process facts for deterministic tests. `readRegistryValues` is
 *  the native registry boundary; values are raw (unexpanded) default strings or
 *  null when that hive/key/value is absent. */
export interface AppPathsDeps {
  readonly readRegistryValues: (exeName: string) => AppPathsHiveValues
  readonly fileExists: (path: string) => Promise<boolean>
  readonly env: NodeJS.ProcessEnv
}

/**
 * Resolve one registered executable name to its verified on-disk path:
 * HKCU's raw value then HKLM's, first value that expands to an existing file
 * wins. Null when no root proves a launcher.
 */
export async function readAppPathsTarget(exeName: string, deps: AppPathsDeps): Promise<string | null> {
  let values: AppPathsHiveValues
  try {
    values = deps.readRegistryValues(exeName)
  } catch {
    return null
  }
  for (const rawValue of [values.hkcu, values.hklm]) {
    const raw = (rawValue ?? '').trim()
    if (raw === '') continue
    const expanded = expandEnvReferences(raw.replace(/^"|"$/g, ''), deps.env, /%([^%]+)%/g)
    if (expanded !== null && (await deps.fileExists(expanded))) return expanded
  }
  return null
}

/** The real registry boundary: the native addon's `readAppPathValues` when
 *  loaded. A missing addon/export or a thrown call yields no values (both
 *  hives absent), which proves nothing — the caller's fixed default paths
 *  still run. */
export function hostAppPathsReadRegistry(
  exeName: string,
  addon: Pick<NativeWin32Addon, 'readAppPathValues'> | null = nativeWin32,
): AppPathsHiveValues {
  const read = addon?.readAppPathValues
  if (typeof read !== 'function') return { hkcu: null, hklm: null }
  try {
    const values = read.call(addon, exeName)
    return {
      hkcu: typeof values?.hkcu === 'string' ? values.hkcu : null,
      hklm: typeof values?.hklm === 'string' ? values.hklm : null,
    }
  } catch {
    return { hkcu: null, hklm: null }
  }
}

/** The real disk-existence fact the reader verifies resolved values with. */
export async function hostAppPathsFileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
