// Official DingTalk CLI connector plugin.
//
// The host provides CLI account operations, the bounded runner, the Plugin
// Center account UI, and model runtime context. This plugin pins the dws
// release archive + guide archive, downloads them with exact size/checksum
// verification, maps dws auth commands to account states, and contributes the
// packaged entry skill over the downloaded guides.

import { fileURLToPath } from 'node:url'
import {
  dwsExecutablePath,
  dwsSkillRoot,
  ensureDwsExecutable,
  ensureDwsSkills,
  isDwsExecutableInstalled,
  isDwsSkillsInstalled,
} from './dws-cli.js'

const PROGRAM = 'dws'
const ENTRY = fileURLToPath(new URL('../skills/dingtalk/SKILL.md', import.meta.url))
const AUTHORIZATION_LINK = /^\s*(https:\/\/\S+)\s*$/u
const INCONCLUSIVE = new Set(['local_state_requires_repair', 'local_state_unreadable', 'ciphertext_key_mismatch', 'dek_missing', 'keychain_unavailable'])

type LocalizedText = { en: string; zh: string }
const text = (en: string, zh: string): LocalizedText => ({ en, zh })

export type DingtalkAccountState =
  | { state: 'unchecked' | 'not-installed' | 'signed-out' | 'unverified' }
  | { state: 'connected'; userName?: string; corpName?: string }

interface DwsStatus {
  authenticated: boolean
  reason?: string
  user_name?: string
  corp_name?: string
  corp_id?: string
  user_id?: string
}

const SKILL_DESCRIPTION = '钉钉插件：通过 dws 使用钉钉的日程与会议室、待办、群聊与机器人、通讯录、文档、钉盘、知识库、AI 表格、邮箱、AI 听记、审批、考勤、日志、白板、AI 搜问和事件监听等功能。用户提到钉钉或这些功能，或给出 alidocs.dingtalk.com 等钉钉链接时，先加载本技能，再按索引读取对应子指南。'

const COPY = {
  title: text('DingTalk account', '钉钉账号'),
  hint: text(
    "The DingTalk account is shared with dws in this computer's terminal. Turning the plugin off does not sign out.",
    '钉钉账号与这台电脑终端里的 dws 共用；关闭插件不会退出登录。',
  ),
  activation: {
    title: text('Connect your DingTalk account', '连接钉钉账号'),
    body: text('The DingTalk plugin is on. Connect your DingTalk account to use it in conversations.', '钉钉插件已开启。连接你的钉钉账号后，就可以在对话中使用它。'),
    connect: text('Connect DingTalk', '连接钉钉'),
  },
}

const T = {
  checking: text('Checking connection', '正在检查连接'),
  unavailable: text('Cannot confirm sign-in right now', '暂时无法确认登录状态'),
  detailDisconnected: text(
    'Sign in with a DingTalk account that belongs to an organization to use calendar, to-dos, docs, AI tables, group chats, contacts, and more in conversations. An organization admin must first turn on CLI access in the DingTalk developer console; until then, you can request it on the authorization page.',
    '登录已加入组织的钉钉账号后，就可以在对话中使用日程、待办、文档、AI 表格、群聊和通讯录等功能。组织管理员需要先在钉钉开发者后台开启 CLI 访问；未开启时，可以在授权页向管理员申请。',
  ),
  detailUnavailable: text(
    'The existing sign-in is kept. Try again later.',
    '已保留现有登录，可以稍后重试。',
  ),
  detailMissing: text(
    'dws or its skills could not be downloaded. Check the network or proxy, then retry.',
    '没能下载 dws 或它的技能，请检查网络或代理后重试。',
  ),
  detailConnected: text(
    'Ask the agent to use DingTalk directly in a conversation.',
    '可以在对话中直接请 Agent 使用钉钉。',
  ),
  actionConnect: text('Connect DingTalk', '连接钉钉'),
  actionSignOut: text('Sign out', '退出登录'),
  actionAddAccount: text('Sign in to another organization', '登录其他组织'),
  actionRetry: text('Retry', '重试'),
  confirmSignOut: text(
    "This signs out the current DingTalk account, including in dws in this computer's terminal. Accounts of other organizations signed in on this computer stay signed in.",
    '将退出当前钉钉账号，这台电脑终端里的 dws 也会退出这个账号；本机登录的其他组织账号不受影响。',
  ),
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseDwsStatus(stdout: string): { account: DingtalkAccountState; profile?: string } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.authenticated !== 'boolean') return null
  const status = parsed as unknown as DwsStatus
  if (!status.authenticated) {
    return {
      account: status.reason !== undefined && INCONCLUSIVE.has(status.reason)
        ? { state: 'unverified' }
        : { state: 'signed-out' },
    }
  }
  const account: DingtalkAccountState = {
    state: 'connected',
    ...(status.user_name === undefined ? {} : { userName: status.user_name }),
    ...(status.corp_name === undefined ? {} : { corpName: status.corp_name }),
  }
  const profile = status.corp_id !== undefined && status.user_id !== undefined
    ? `${status.corp_id}:${status.user_id}`
    : undefined
  return { account, ...(profile === undefined ? {} : { profile }) }
}

function present(account: DingtalkAccountState) {
  switch (account.state) {
    case 'unchecked':
      return { phase: 'checking', detail: T.checking, buttons: [] }
    case 'not-installed':
      return {
        phase: 'unavailable',
        detail: T.detailMissing,
        buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' }, label: T.actionRetry }],
      }
    case 'unverified':
      return {
        phase: 'unavailable',
        detail: T.detailUnavailable,
        buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' }, label: T.actionRetry }],
      }
    case 'signed-out':
      return {
        phase: 'disconnected',
        detail: T.detailDisconnected,
        buttons: [{ id: 'connect', action: { kind: 'start', operation: 'sign-in' }, label: T.actionConnect }],
        activation: { operation: 'sign-in' },
      }
    case 'connected': {
      let detail = T.detailConnected
      if (account.userName !== undefined) {
        detail = account.corpName === undefined
          ? text(
              `Signed in as ${account.userName}. ${T.detailConnected.en}`,
              `已登录为 ${account.userName}。${T.detailConnected.zh}`,
            )
          : text(
              `Signed in as ${account.userName} at ${account.corpName}. ${T.detailConnected.en}`,
              `已登录为 ${account.corpName} 的 ${account.userName}。${T.detailConnected.zh}`,
            )
      }
      return {
        phase: 'connected',
        detail,
        buttons: [
          { id: 'add-account', action: { kind: 'start', operation: 'sign-in' }, label: T.actionAddAccount },
          {
            id: 'sign-out',
            action: { kind: 'start', operation: 'sign-out' },
            label: T.actionSignOut,
            confirm: T.confirmSignOut,
          },
        ],
      }
    }
  }
}

export function activate(ctx: any): void {
  const executable = () => dwsExecutablePath(ctx.dataDir)
  const skillRoot = () => dwsSkillRoot(ctx.dataDir)
  let profile: string | undefined

  async function check(control: any): Promise<DingtalkAccountState> {
    const result = await control.run('auth-status', ['auth', 'status', '--format', 'json'])
    const parsed = result.exitCode === 0 ? parseDwsStatus(result.stdout) : null
    if (parsed === null) {
      throw new Error(`dingtalk: auth status exited with ${String(result.exitCode)} or printed an unknown status`)
    }
    profile = parsed.profile
    control.publish(parsed.account)
    return parsed.account
  }

  async function perform(kind: string, control: any): Promise<void> {
    if (kind === 'check') {
      await check(control)
      return
    }
    if (kind === 'sign-in') {
      control.stage('authorizing')
      const login = await control.run('auth-login', ['auth', 'login', '--no-browser', '--format', 'json'], {
        awaitsUser: true,
        onLine: (line: string) => {
          const link = AUTHORIZATION_LINK.exec(line)
          if (link !== null) control.offer(link[1])
        },
      })
      if (login.exitCode !== 0) throw new Error('dingtalk: auth login failed')
      control.stage('checking')
      if ((await check(control)).state !== 'connected') {
        throw new Error('dingtalk: auth login left no signed-in account')
      }
      return
    }
    if (kind === 'sign-out') {
      if (profile === undefined) throw new Error('dingtalk: no signed-in account to sign out')
      control.stage('signing-out')
      const logout = await control.run('auth-logout', ['auth', 'logout', '--profile', profile])
      if (logout.exitCode !== 0) throw new Error('dingtalk: auth logout failed')
      await check(control)
      return
    }
    throw new Error(`dingtalk: unsupported operation ${kind}`)
  }

  ctx.contributions.register('skills', {
    id: `${ctx.pluginId}:skills:dingtalk`,
    list: () => {
      const root = skillRoot()
      if (!isDwsSkillsInstalled(root)) return { namespace: 'dingtalk' }
      return {
        namespace: 'dingtalk',
        skills: [{
          scope: 'plugin',
          name: 'dingtalk',
          description: SKILL_DESCRIPTION,
          path: ENTRY,
          relativePath: ENTRY,
          readOnly: true,
          valid: true,
          errors: [],
          baseDir: root,
        }],
      }
    },
    describe: () => ({ name: 'DingTalk guides', tags: ['dingtalk'] }),
  })

  ctx.cliAccounts.register({
    name: 'dingtalk',
    cli: { product: 'DingTalk', program: PROGRAM, executable, scripts: true },
    prepare: {
      phase: 'downloading',
      unprepared: { state: 'not-installed' },
      ready: () => isDwsExecutableInstalled(executable()) && isDwsSkillsInstalled(skillRoot()),
      async run(signal: AbortSignal) {
        await ensureDwsExecutable({ dataDir: ctx.dataDir, signal, log: ctx.log })
        await ensureDwsSkills({ dataDir: ctx.dataDir, signal, log: ctx.log })
        ctx.contributions.refresh()
      },
    },
    account: { state: 'unchecked' },
    check: 'check',
    cancellable: ['downloading', 'authorizing'],
    authorizationHosts: ['login.dingtalk.com'],
    operations: () => ['check', 'sign-in', 'sign-out'],
    copy: COPY,
    present,
    perform,
  })
}
