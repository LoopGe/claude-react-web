// Global management commands for the Computer Use settings page. The client
// settings page can only reach the service through its own commands, so the
// host permission checker stays the single gate.

import type { PluginCommandHandler } from '@claude-react-web/plugin-api'
import type { ComputerUseService } from './computer-use-service.js'
import { jsonCommand, requireString } from './command-utils.js'

export function createComputerUseAdminCommands(
  service: ComputerUseService,
): Record<string, PluginCommandHandler> {
  return {
    permissions: jsonCommand(async () => service.permissionState()),
    'revoke-always': jsonCommand(async (params) => ({
      ok: true,
      changed: await service.revokeAlways(requireString(params, 'appId')),
    })),
    'clear-denied': jsonCommand(async (params) => ({
      ok: true,
      changed: await service.clearDenial(requireString(params, 'appId')),
    })),
  }
}