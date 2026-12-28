// Lazy-loaded heavy dialogs/pages extracted from App.tsx.
import { lazy } from 'react'

export const CommandPalette = lazy(() => import('../components/CommandPalette').then((m) => ({ default: m.CommandPalette })))
export const ResumeSessionDialog = lazy(() => import('../components/session-list/ResumeSessionDialog').then((m) => ({ default: m.ResumeSessionDialog })))
export const ShortcutHelp = lazy(() => import('../components/ShortcutHelp').then((m) => ({ default: m.ShortcutHelp })))
export const GlobalSettingsModal = lazy(() => import('../components/GlobalSettingsModal').then((m) => ({ default: m.GlobalSettingsModal })))
export const PluginCenterPage = lazy(() => import('../components/PluginCenter/PluginCenterPage').then((m) => ({ default: m.PluginCenterPage })))
export const UpdateDialog = lazy(() => import('../components/UpdateDialog').then((m) => ({ default: m.UpdateDialog })))
export const SetupPage = lazy(() => import('../components/SetupPage').then((m) => ({ default: m.SetupPage })))
export const SnippetsManagerDialog = lazy(() => import('../components/SnippetsManagerDialog').then((m) => ({ default: m.SnippetsManagerDialog })))
export const PromptDialog = lazy(() => import('../components/PromptDialog').then((m) => ({ default: m.PromptDialog })))
export const UploadsManagerDialog = lazy(() => import('../components/UploadsManagerDialog').then((m) => ({ default: m.UploadsManagerDialog })))
export const AutomationsPage = lazy(() => import('../components/AutomationsPage').then((m) => ({ default: m.AutomationsPage })))
export const StructuredPanel = lazy(() => import('../components/StructuredPanel').then((m) => ({ default: m.StructuredPanel })))
