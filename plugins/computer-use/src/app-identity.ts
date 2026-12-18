// Application identity for per-app consent on Windows.
//
// Strong identities prefer the packaged/UWP AUMID when present, then the
// canonical executable path, and fall back to a weak process-name identity.
// Attributes are permission-matching metadata only; the native helper keeps
// its own opaque ids.

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { win32 } from 'node:path'

export const ATTR_AUMID = 'windows.aumid'
export const ATTR_PACKAGE_FAMILY = 'windows.packageFamily'
export const ATTR_EXECUTABLE_PATH = 'windows.executablePath'

export type AppAttributes = Record<string, string[]>

export interface AppIdentity {
  id: string
  name: string
  executablePath?: string
  weak?: boolean
  /** Permission-matching attributes (AUMID, package family, canonical path). */
  attributes?: AppAttributes
  /** Optional small raster icon (`data:image/png;base64,...`) for the card. */
  icon?: string
}

export interface ProcessIdentitySource {
  processName?: string | null
  executablePath?: string | null
  aumid?: string | null
  packageFamilyName?: string | null
}

export interface IdentityAttributesSource {
  executablePath?: string
  attributes?: AppAttributes
}

export function displayNameFromProcess(
  processName: string | null | undefined,
  executablePath?: string | null,
): string {
  const candidate = (processName ?? '').trim() || (executablePath ? win32.basename(executablePath.trim()) : '')
  if (!candidate) return 'Unknown application'
  return candidate.replace(/\.exe$/i, '')
}

/** Canonical path used only for identity matching: resolves links and 8.3
 *  names when possible, then normalizes case and separators. */
export function canonicalExecutablePath(executablePath: string): string {
  let resolved = executablePath.trim()
  try {
    resolved = realpathSync.native(resolved)
  } catch {
    // The file may be gone or unreadable; fall back to lexical normalization.
  }
  return win32.normalize(resolved).replace(/[\\/]+$/, '').toLowerCase()
}

export function normalizeAumid(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  // AUMIDs are case-insensitive on Windows; store the lowercase key so the
  // window property and process API spellings merge into one identity.
  return value.trim().toLowerCase()
}

export function normalizePackageFamily(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase()
}

function addAttribute(target: AppAttributes, key: string, value: string): void {
  if (value.length === 0) return
  const values = target[key] ?? []
  if (!values.includes(value)) values.push(value)
  target[key] = values
}

function attributesFor(
  canonicalPath: string | null,
  aumid: string,
  packageFamily: string,
): AppAttributes | undefined {
  const attributes: AppAttributes = {}
  if (aumid.length > 0) addAttribute(attributes, ATTR_AUMID, aumid)
  if (packageFamily.length > 0) addAttribute(attributes, ATTR_PACKAGE_FAMILY, packageFamily)
  if (canonicalPath) addAttribute(attributes, ATTR_EXECUTABLE_PATH, canonicalPath)
  return Object.keys(attributes).length > 0 ? attributes : undefined
}

/** Normalize stored/observed attributes into the canonical namespace form. */
export function normalizeAttributes(input: unknown): AppAttributes | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const attributes: AppAttributes = {}
  for (const [rawKey, rawValues] of Object.entries(input as Record<string, unknown>)) {
    if (typeof rawKey !== 'string' || rawKey.trim() === '' || !Array.isArray(rawValues)) continue
    for (const rawValue of rawValues) {
      if (typeof rawValue !== 'string') continue
      if (rawKey === ATTR_AUMID) addAttribute(attributes, rawKey, normalizeAumid(rawValue))
      else if (rawKey === ATTR_PACKAGE_FAMILY) addAttribute(attributes, rawKey, normalizePackageFamily(rawValue))
      else if (rawKey === ATTR_EXECUTABLE_PATH) {
        const trimmed = rawValue.trim()
        if (trimmed !== '') addAttribute(attributes, rawKey, canonicalExecutablePath(trimmed))
      } else {
        addAttribute(attributes, rawKey, rawValue.trim())
      }
    }
  }
  return Object.keys(attributes).length > 0 ? attributes : undefined
}

export function mergeAttributes(current: AppAttributes | undefined, incoming: AppAttributes | undefined): AppAttributes | undefined {
  const merged: AppAttributes = {}
  for (const source of [current, incoming]) {
    if (!source) continue
    for (const [key, values] of Object.entries(source)) {
      for (const value of values) addAttribute(merged, key, value)
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

const MATCHING_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([ATTR_AUMID, ATTR_EXECUTABLE_PATH])

/** Whether two attribute sets share a value that may bridge consent records.
 *  Package family is stored metadata only; distinct app entries in one package
 *  must not inherit each other's consent. */
export function sharesMatchingAttributes(
  a: AppAttributes | undefined,
  b: AppAttributes | undefined,
): boolean {
  if (!a || !b) return false
  for (const [key, values] of Object.entries(a)) {
    if (!MATCHING_ATTRIBUTE_KEYS.has(key)) continue
    const other = b[key]
    if (other && values.some((value) => other.includes(value))) return true
  }
  return false
}

/** Matching attributes for an identity or stored record. Legacy records
 *  without explicit attributes derive their canonical path attribute. */
export function attributesOf(source: IdentityAttributesSource): AppAttributes | undefined {
  const normalized = normalizeAttributes(source.attributes)
  if (normalized && Object.keys(normalized).length > 0) return normalized
  const path = typeof source.executablePath === 'string' ? source.executablePath.trim() : ''
  if (path === '') return undefined
  const attributes: AppAttributes = {}
  addAttribute(attributes, ATTR_EXECUTABLE_PATH, canonicalExecutablePath(path))
  return attributes
}

export function sharesIdentityAttribute(a: AppIdentity, b: AppIdentity): boolean {
  return sharesMatchingAttributes(attributesOf(a), attributesOf(b))
}

/** One stable token per matching attribute value, used to serialize
 *  concurrent requests for aliases of the same application. */
export function matchingAttributeTokens(attributes: AppAttributes | undefined): string[] {
  if (!attributes) return []
  const tokens: string[] = []
  for (const [key, values] of Object.entries(attributes)) {
    if (!MATCHING_ATTRIBUTE_KEYS.has(key)) continue
    for (const value of values) tokens.push(`${key}\u0000${value}`)
  }
  return tokens
}

function isFrameHostExecutable(executablePath?: string | null): boolean {
  const path = (executablePath ?? '').trim()
  return path !== '' && win32.basename(path).toLowerCase() === 'applicationframehost.exe'
}

function displayNameForAumid(aumid: string, processName?: string | null, executablePath?: string | null): string {
  const process = (processName ?? '').trim()
  if (process !== '' && process.toLowerCase() !== 'applicationframehost.exe') {
    return displayNameFromProcess(process, executablePath)
  }
  const pathBase = executablePath ? win32.basename(executablePath) : ''
  if (process === '' && pathBase !== '' && pathBase.toLowerCase() !== 'applicationframehost.exe') {
    return displayNameFromProcess(undefined, executablePath)
  }
  const packagePart = aumid.split('!')[0] ?? ''
  const packageId = packagePart.split('_')[0] ?? ''
  if (packageId.length > 0) return packageId
  return displayNameFromProcess(processName, executablePath)
}

export function executableAppIdentity(
  executablePath: string,
  nameHint?: string | null,
  packageFamilyName?: string | null,
): AppIdentity {
  const canonical = canonicalExecutablePath(executablePath)
  return {
    id: createHash('sha256').update(`windows-exe\0${canonical}`).digest('hex'),
    name: displayNameFromProcess(nameHint, executablePath),
    executablePath: executablePath.trim(),
    attributes: attributesFor(canonical, '', normalizePackageFamily(packageFamilyName)),
  }
}

export function aumidAppIdentity(
  aumid: string,
  options: {
    nameHint?: string | null
    executablePath?: string | null
    packageFamilyName?: string | null
  } = {},
): AppIdentity {
  const rawAumid = typeof aumid === 'string' ? aumid.trim() : ''
  const normalizedAumid = normalizeAumid(aumid)
  if (normalizedAumid.length === 0) throw new Error('AUMID is required')
  const executablePath = (options.executablePath ?? '').trim()
  const isFrameHost = (options.nameHint ?? '').trim().toLowerCase() === 'applicationframehost.exe'
    || isFrameHostExecutable(executablePath)
  const canonical = executablePath.length > 0 && !isFrameHost
    ? canonicalExecutablePath(executablePath)
    : null
  let packageFamily = normalizePackageFamily(options.packageFamilyName)
  if (packageFamily === '') {
    const separator = normalizedAumid.indexOf('!')
    if (separator > 0) packageFamily = normalizePackageFamily(normalizedAumid.slice(0, separator))
  }
  return {
    id: createHash('sha256').update(`windows-aumid\0${normalizedAumid}`).digest('hex'),
    name: displayNameForAumid(rawAumid, options.nameHint, executablePath),
    ...(executablePath.length > 0 ? { executablePath } : {}),
    attributes: attributesFor(canonical, normalizedAumid, packageFamily),
  }
}

export function weakProcessAppIdentity(processName: string): AppIdentity {
  const normalized = processName.trim().toLowerCase()
  return {
    id: createHash('sha256').update(`windows-process\0${normalized}`).digest('hex'),
    name: displayNameFromProcess(processName),
    weak: true,
  }
}

export function appIdentityFromProcess(source: ProcessIdentitySource): AppIdentity | null {
  const aumid = normalizeAumid(source.aumid)
  const executablePath = typeof source.executablePath === 'string' ? source.executablePath.trim() : ''
  const processName = typeof source.processName === 'string' ? source.processName.trim() : ''
  if (aumid.length > 0) {
    return aumidAppIdentity(typeof source.aumid === 'string' ? source.aumid : aumid, {
      nameHint: source.processName,
      ...(executablePath.length > 0 ? { executablePath } : {}),
      ...(source.packageFamilyName ? { packageFamilyName: source.packageFamilyName } : {}),
    })
  }
  // ApplicationFrameHost hosts every packaged/UWP app. Without an AUMID it
  // cannot identify which app a window belongs to, so never fall back to a
  // shared host path or process identity.
  if (isFrameHostExecutable(executablePath) || processName.toLowerCase() === 'applicationframehost.exe') {
    return null
  }
  if (executablePath.length > 0) {
    return executableAppIdentity(executablePath, source.processName, source.packageFamilyName)
  }
  if (processName.length > 0) return weakProcessAppIdentity(processName)
  return null
}

export function appIdentityFromPath(executablePath: string): AppIdentity {
  return executableAppIdentity(executablePath)
}