// The shipped dictionary set — the only place that knows which namespaces exist
// and which locales define them.
//
// Adding a namespace means: author `en/<ns>.ts`, mirror it in every other
// locale, register it here, add the namespace to `NamespaceKeys` (that is what
// gives `useT('<ns>')` its key autocomplete and compile-time typo check).
//
// Adding a locale means: add it to `LOCALE_IDS` in ../locales.ts, then add the
// per-namespace table below. The parity test enumerates `LOCALE_IDS`, so an
// unregistered locale fails instead of silently falling back to English for
// every string.

import type { LocaleDictionaries } from '../translate'
import { en as chatEn, type ChatKey } from './en/chat'
import { en as errorsEn, type ErrorsKey } from './en/errors'
import { en as filesEn, type FilesKey } from './en/files'
import { en as commonEn, type CommonKey } from './en/common'
import { en as gitEn, type GitKey } from './en/git'
import { en as helpEn, type HelpKey } from './en/help'
import { en as mcpEn, type McpKey } from './en/mcp'
import { en as navEn, type NavKey } from './en/nav'
import { en as permissionEn, type PermissionKey } from './en/permission'
import { en as pluginCenterEn, type PluginCenterKey } from './en/pluginCenter'
import { en as pluginPanelsEn, type PluginPanelKey } from './en/pluginPanels'
import { en as pluginUiEn, type PluginUiKey } from './en/pluginUi'
import { en as settingsEn, type SettingsKey } from './en/settings'
import { en as settingsPanelEn, type SettingsPanelKey } from './en/settingsPanel'
import { en as setupEn, type SetupKey } from './en/setup'
import { en as statusEn, type StatusKey } from './en/status'
import { en as resourcesEn, type ResourcesKey } from './en/resources'
import { en as structuredEn, type StructuredKey } from './en/structured'
import { en as runtimeEn, type RuntimeKey } from './en/runtime'
import { en as tasksEn, type TasksKey } from './en/tasks'
import { en as automationsEn, type AutomationsKey } from './en/automations'
import { en as transcriptEn, type TranscriptKey } from './en/transcript'
import { zh as chatZh } from './zh/chat'
import { zh as errorsZh } from './zh/errors'
import { zh as filesZh } from './zh/files'
import { zh as commonZh } from './zh/common'
import { zh as gitZh } from './zh/git'
import { zh as helpZh } from './zh/help'
import { zh as mcpZh } from './zh/mcp'
import { zh as navZh } from './zh/nav'
import { zh as permissionZh } from './zh/permission'
import { zh as pluginCenterZh } from './zh/pluginCenter'
import { zh as pluginPanelsZh } from './zh/pluginPanels'
import { zh as pluginUiZh } from './zh/pluginUi'
import { zh as settingsZh } from './zh/settings'
import { zh as settingsPanelZh } from './zh/settingsPanel'
import { zh as setupZh } from './zh/setup'
import { zh as statusZh } from './zh/status'
import { zh as resourcesZh } from './zh/resources'
import { zh as structuredZh } from './zh/structured'
import { zh as runtimeZh } from './zh/runtime'
import { zh as tasksZh } from './zh/tasks'
import { zh as automationsZh } from './zh/automations'
import { zh as transcriptZh } from './zh/transcript'

/** namespace → its key union. The single source of typing for `useT`. */
export interface NamespaceKeys {
  common: CommonKey
  settings: SettingsKey
  settingsPanel: SettingsPanelKey
  nav: NavKey
  chat: ChatKey
  setup: SetupKey
  transcript: TranscriptKey
  permission: PermissionKey
  errors: ErrorsKey
  runtime: RuntimeKey
  status: StatusKey
  git: GitKey
  help: HelpKey
  pluginCenter: PluginCenterKey
  pluginPanels: PluginPanelKey
  pluginUi: PluginUiKey
  mcp: McpKey
  tasks: TasksKey
  files: FilesKey
  structured: StructuredKey
  resources: ResourcesKey
  automations: AutomationsKey
}

export type Namespace = keyof NamespaceKeys

export const DICTIONARIES: LocaleDictionaries = {
  en: {
    common: commonEn,
    settings: settingsEn,
    settingsPanel: settingsPanelEn,
    nav: navEn,
    chat: chatEn,
    setup: setupEn,
    transcript: transcriptEn,
    permission: permissionEn,
    errors: errorsEn,
    runtime: runtimeEn,
    status: statusEn,
    git: gitEn,
    help: helpEn,
    pluginCenter: pluginCenterEn,
    pluginPanels: pluginPanelsEn,
    pluginUi: pluginUiEn,
    mcp: mcpEn,
    tasks: tasksEn,
    files: filesEn,
    structured: structuredEn,
    resources: resourcesEn,
    automations: automationsEn,
  },
  zh: {
    common: commonZh,
    settings: settingsZh,
    settingsPanel: settingsPanelZh,
    nav: navZh,
    chat: chatZh,
    setup: setupZh,
    transcript: transcriptZh,
    permission: permissionZh,
    errors: errorsZh,
    runtime: runtimeZh,
    status: statusZh,
    git: gitZh,
    help: helpZh,
    pluginCenter: pluginCenterZh,
    pluginPanels: pluginPanelsZh,
    pluginUi: pluginUiZh,
    mcp: mcpZh,
    tasks: tasksZh,
    files: filesZh,
    structured: structuredZh,
    resources: resourcesZh,
    automations: automationsZh,
  },
}
