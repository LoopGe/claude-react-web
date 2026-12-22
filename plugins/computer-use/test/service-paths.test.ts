import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { redirectAsarPath, resolveHelperExecutablePath } from '../src/service.js'

describe('asar helper path resolution', () => {
  it('redirects the app.asar segment nearest the module for both separators', () => {
    expect(
      redirectAsarPath(
        'C:\\Users\\app.asar\\resources\\app.asar\\dist\\plugins\\computer-use\\dist\\win-x64\\CuaHelper.exe',
        '\\',
      ),
    ).toBe(
      'C:\\Users\\app.asar\\resources\\app.asar.unpacked\\dist\\plugins\\computer-use\\dist\\win-x64\\CuaHelper.exe',
    )
    expect(redirectAsarPath('/opt/resources/app.asar/dist/x/CuaHelper.exe', '/')).toBe(
      '/opt/resources/app.asar.unpacked/dist/x/CuaHelper.exe',
    )
    expect(redirectAsarPath('/opt/resources/plain/dist/x/CuaHelper.exe', '/')).toBe(
      '/opt/resources/plain/dist/x/CuaHelper.exe',
    )
  })

  it('resolveHelperExecutablePath redirects an app.asar module URL and leaves plain URLs alone', () => {
    const resources = join(tmpdir(), 'crw-asar-test', 'resources')
    const moduleUrl = pathToFileURL(
      join(resources, 'app.asar', 'dist', 'plugins', 'computer-use', 'dist', 'service.mjs'),
    ).href
    expect(resolveHelperExecutablePath(moduleUrl)).toBe(
      join(resources, 'app.asar.unpacked', 'dist', 'plugins', 'computer-use', 'dist', 'win-x64', 'CuaHelper.exe'),
    )
    const plainUrl = pathToFileURL(join(resources, 'plain', 'dist', 'service.mjs')).href
    expect(resolveHelperExecutablePath(plainUrl)).toBe(
      join(resources, 'plain', 'dist', 'win-x64', 'CuaHelper.exe'),
    )
  })
})
