// Official Feishu / Lark CLI connector plugin.
//
// The host provides CLI account operations, the bounded runner, the Plugin
// Center account UI, and model runtime context. This plugin pins @larksuite/cli,
// runs its checksum-verified binary installer, maps lark-cli auth/config
// commands to account states, and contributes the packaged entry skill.

import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureLarkCli,
  isLarkCliInstalled,
  larkCliExecutablePath,
} from './lark-cli.js'

const PROGRAM = 'lark-cli'
const ENTRY = fileURLToPath(new URL('../skills/feishu/SKILL.md', import.meta.url))
const CONFIG_LINK = /^\s*(https:\/\/\S+)\s*$/u
const SIGNED_OUT = new Set(['missing', 'not_configured', 'needs_refresh'])

type LocalizedText = { en: string; zh: string }
const text = (en: string, zh: string): LocalizedText => ({ en, zh })

export type FeishuAccountState =
  | { state: 'unchecked' | 'not-installed' | 'unconfigured' }
  | { state: 'signed-out' | 'unverified'; appId: string }
  | { state: 'connected'; appId: string; userName?: string }

export interface ParsedAuthStatus {
  account: FeishuAccountState
  openId?: string
}

export type FeishuLoginEvent =
  | { type: 'link'; url: string }
  | { type: 'complete'; openId: string; missing: string[] }

const SKILL_DESCRIPTION = "Feishu (飞书) and Lark through the bundled lark-cli: documents and wiki, Base, sheets, slides, Drive files, messages and group chats, calendar, video meetings and minutes, tasks, approvals, mail, contacts, OKR, attendance, events, and the CLI's app setup and sign-in. Load it before any Feishu or Lark task; it indexes the guides and how to open them."

const COPY = {
  title: text('Feishu account', '飞书账号'),
  hint: text(
    "The Feishu account is shared with the Feishu CLI in this computer's terminal.",
    '飞书账号与这台电脑终端里的飞书 CLI 共用。',
  ),
  activation: {
    title: text('Connect your Feishu account', '连接飞书账号'),
    body: text('The Feishu plugin is on. Connect your Feishu account to use it in conversations.', '飞书插件已开启。连接你的飞书账号后，就可以在对话中使用它。'),
    connect: text('Connect Feishu', '连接飞书'),
  },
}

const T = {
  checking: text('Checking connection', '正在检查连接'),
  unavailable: text('Cannot confirm sign-in right now', '暂时无法确认登录状态'),
  detailNoApp: text(
    'Link a Feishu app first, either a new one or one you already have, then sign in to Feishu. After that, you can use Feishu docs, messages, and other features you authorize in conversations.',
    '先关联一个飞书应用（可以新建，也可以选择已有应用），再登录飞书账号。连接后，可以在对话中使用飞书文档、消息及其他你授权的功能。',
  ),
  detailSignedOut: text(
    'A Feishu app is linked. Sign in to Feishu to use it in conversations.',
    '已关联飞书应用。登录飞书账号后，就可以在对话中使用飞书。',
  ),
  detailUnavailable: text(
    'The existing setup and sign-in are kept. Try again later.',
    '已保留现有配置和登录，可以稍后重试。',
  ),
  detailMissing: text(
    'The Feishu CLI could not be downloaded. Check the network or proxy, then retry.',
    '没能下载飞书 CLI，请检查网络或代理后重试。',
  ),
  detailConnected: text(
    'Ask the agent to use Feishu directly in a conversation.',
    '可以在对话中直接请 Agent 使用飞书。',
  ),
  actionConnect: text('Connect Feishu', '连接飞书'),
  actionLinkApp: text('Link Feishu app', '关联飞书应用'),
  actionSignIn: text('Sign in to Feishu', '登录飞书账号'),
  actionReplaceApp: text('Change app', '更换应用'),
  actionSignOut: text('Sign out', '退出登录'),
  actionRetry: text('Retry', '重试'),
  confirmSignOut: text(
    "This signs out the Feishu CLI's default account, including lark-cli in this computer's terminal. The linked Feishu app is kept.",
    '将退出飞书 CLI 的默认账号，这台电脑终端里的 lark-cli 也会一起退出。已关联的飞书应用会保留。',
  ),
  confirmReplaceApp: text(
    'A Feishu page opens where you create or choose an app. The Feishu CLI on this computer, including lark-cli in its terminal, is then configured with that app only, and you sign in to Feishu again.',
    '将打开飞书页面，新建或选择一个应用。这台电脑上飞书 CLI 的配置会替换为这个应用，终端里的 lark-cli 也一样；更换后需要重新登录飞书账号。',
  ),
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isNotConfiguredOutput(textValue: string): boolean {
  try {
    const parsed = JSON.parse(textValue) as unknown
    if (!isRecord(parsed) || parsed.ok !== false || !isRecord(parsed.error)) return false
    return parsed.error.subtype === 'not_configured'
  } catch {
    return false
  }
}

export function parseAuthStatusOutput(output: string): ParsedAuthStatus | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.appId !== 'string' || parsed.appId.length === 0) return null
  const identities = parsed.identities
  if (!isRecord(identities) || !isRecord(identities.user)) return null
  const user = identities.user
  if (typeof user.status !== 'string' || typeof user.available !== 'boolean') return null
  if (user.verified !== undefined && typeof user.verified !== 'boolean') return null
  if (user.userName !== undefined && typeof user.userName !== 'string') return null
  if (user.openId !== undefined && typeof user.openId !== 'string') return null
  const appId = parsed.appId
  const account: FeishuAccountState = user.available && user.verified === true
    ? { state: 'connected', appId, ...(user.userName === undefined ? {} : { userName: user.userName }) }
    : { state: SIGNED_OUT.has(user.status) ? 'signed-out' : 'unverified', appId }
  return { account, ...(user.openId === undefined ? {} : { openId: user.openId }) }
}

export function parseLoginEvent(line: string): FeishuLoginEvent | null {
  if (!line.trimStart().startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed.event === 'device_authorization' && typeof parsed.verification_uri_complete === 'string') {
    return { type: 'link', url: parsed.verification_uri_complete }
  }
  if (parsed.event === 'authorization_complete' && typeof parsed.user_open_id === 'string' && parsed.user_open_id.length > 0) {
    const missing = Array.isArray(parsed.missing) && parsed.missing.every((item) => typeof item === 'string')
      ? parsed.missing as string[]
      : []
    return { type: 'complete', openId: parsed.user_open_id, missing }
  }
  return null
}

async function check(control: any): Promise<ParsedAuthStatus> {
  const result = await control.run('auth-status', ['auth', 'status', '--verify', '--json'])
  if (result.exitCode !== 0) {
    if (!isNotConfiguredOutput(result.stderr)) throw new Error('feishu: auth status failed')
    const account: FeishuAccountState = { state: 'unconfigured' }
    control.publish(account)
    return { account }
  }
  const parsed = parseAuthStatusOutput(result.stdout)
  if (parsed === null) throw new Error('feishu: auth status returned invalid JSON')
  control.publish(parsed.account)
  return parsed
}

async function linkApp(control: any): Promise<void> {
  control.stage('configuring')
  let offered = false
  const setup = await control.run('config-init', ['config', 'init', '--new'], {
    awaitsUser: true,
    onLine: (line: string) => {
      if (offered) return
      const link = CONFIG_LINK.exec(line)
      if (link !== null) offered = control.offer(link[1])
    },
  })
  if (setup.exitCode !== 0) throw new Error('feishu: config init failed')
  control.stage('checking')
  if ((await check(control)).account.state === 'unconfigured') {
    throw new Error('feishu: config init left no app')
  }
}

async function signIn(control: any): Promise<void> {
  control.stage('authorizing')
  let complete: Extract<FeishuLoginEvent, { type: 'complete' }> | undefined
  const login = await control.run('auth-login', ['auth', 'login', '--json'], {
    awaitsUser: true,
    onLine: (line: string) => {
      const event = parseLoginEvent(line)
      if (event === null) return
      if (event.type === 'link') control.offer(event.url)
      else complete = event
    },
  })
  // Exit code 3 reports a sign-in that completed without every requested permission.
  if (complete === undefined || (login.exitCode !== 0 && !(login.exitCode === 3 && complete.missing.length > 0))) {
    throw new Error('feishu: auth login did not complete')
  }
  control.stage('verifying')
  const found = await check(control)
  if (found.account.state !== 'connected' || found.openId !== complete.openId) {
    throw new Error('feishu: sign-in did not verify')
  }
}

async function perform(kind: string, control: any): Promise<void> {
  switch (kind) {
    case 'check':
      await check(control)
      return
    case 'link-app':
      await linkApp(control)
      return
    case 'sign-in':
      await signIn(control)
      return
    case 'sign-out': {
      control.stage('signing-out')
      const result = await control.run('auth-logout', ['auth', 'logout', '--json'])
      if (result.exitCode !== 0) throw new Error('feishu: auth logout failed')
      await check(control)
      return
    }
    default:
      throw new Error(`feishu: unsupported operation ${kind}`)
  }
}

function present(account: FeishuAccountState) {
  switch (account.state) {
    case 'unchecked':
      return { phase: 'checking', detail: T.checking, buttons: [] }
    case 'not-installed':
      return {
        phase: 'unavailable',
        detail: T.detailMissing,
        buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' }, label: T.actionRetry }],
      }
    case 'unconfigured':
      return {
        phase: 'disconnected',
        detail: T.detailNoApp,
        buttons: [{ id: 'link-app', action: { kind: 'start', operation: 'link-app' }, label: T.actionLinkApp }],
        activation: { operation: 'link-app' },
      }
    case 'signed-out':
      return {
        phase: 'disconnected',
        detail: text(
          `Feishu app: ${account.appId}. ${T.detailSignedOut.en}`,
          `飞书应用：${account.appId}。${T.detailSignedOut.zh}`,
        ),
        buttons: [
          { id: 'sign-in', action: { kind: 'start', operation: 'sign-in' }, label: T.actionSignIn },
          { id: 'link-app', action: { kind: 'start', operation: 'link-app' }, label: T.actionReplaceApp, confirm: T.confirmReplaceApp },
        ],
        activation: { operation: 'sign-in' },
      }
    case 'unverified':
      return {
        phase: 'unavailable',
        detail: text(
          `Feishu app: ${account.appId}. ${T.detailUnavailable.en}`,
          `飞书应用：${account.appId}。${T.detailUnavailable.zh}`,
        ),
        buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' }, label: T.actionRetry }],
      }
    case 'connected':
      return {
        phase: 'connected',
        detail: account.userName === undefined
          ? T.detailConnected
          : text(
              `Signed in as ${account.userName}. ${T.detailConnected.en}`,
              `已登录为 ${account.userName}。${T.detailConnected.zh}`,
            ),
        buttons: [{
          id: 'sign-out',
          action: { kind: 'start', operation: 'sign-out' },
          label: T.actionSignOut,
          confirm: T.confirmSignOut,
        }],
      }
  }
}

export function activate(ctx: any): void {
  const executable = () => larkCliExecutablePath(ctx.dataDir)
  ctx.contributions.register('skills', {
    id: `${ctx.pluginId}:skills:feishu`,
    list: () => ({
      namespace: 'feishu',
      skills: [{
        scope: 'plugin',
        name: 'feishu',
        description: SKILL_DESCRIPTION,
        path: ENTRY,
        relativePath: ENTRY,
        readOnly: true,
        valid: true,
        errors: [],
        baseDir: dirname(ENTRY),
      }],
    }),
    describe: () => ({ name: 'Feishu guides', tags: ['feishu'] }),
  })
  ctx.cliAccounts.register({
    name: 'feishu',
    cli: { product: 'Feishu', program: PROGRAM, executable },
    prepare: {
      phase: 'downloading',
      unprepared: { state: 'not-installed' },
      ready: () => isLarkCliInstalled(executable()),
      async run(signal: AbortSignal) {
        await ensureLarkCli({ dataDir: ctx.dataDir, signal, log: ctx.log })
      },
    },
    account: { state: 'unchecked' },
    check: 'check',
    cancellable: ['downloading', 'configuring', 'authorizing'],
    authorizationHosts: ['feishu.cn', 'larksuite.com'],
    operations: () => ['check', 'link-app', 'sign-in', 'sign-out'],
    copy: COPY,
    present,
    perform,
  })
}
