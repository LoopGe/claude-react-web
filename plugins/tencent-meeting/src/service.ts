// Official Tencent Meeting CLI connector plugin.
//
// The host provides CLI account operations, the bounded runner, the Plugin
// Center account UI, and pinned upstream-skill download/cache. This plugin
// pins @tencentcloud/tmeet, maps tmeet auth commands to account states, and
// contributes the packaged entry skill + downloaded tmeet guide.

import { fileURLToPath } from 'node:url'
import {
  ensureTmeetCli,
  isTmeetCliInstalled,
  tmeetCliExecutablePath,
} from './tmeet-cli.js'

export const TMEET_SKILLS = {
  repository: 'TencentCloud/tencentmeeting-cli',
  commit: 'fae35f62615d2b9edf2fa3683957bbaab872e00b',
  directory: 'skills/tmeet-skill',
  exclude: ['skills/tmeet-skill/scripts/agent_init.py'],
  license: 'LICENSE',
  bytes: 190_307,
  sha256: '67226c613c4e0ac4013b2dec9b5c1d11d445d0e067f8cee787de7bff95745caf',
}

const PROGRAM = 'tmeet'
const ENTRY = fileURLToPath(new URL('../skills/tencent-meeting/SKILL.md', import.meta.url))
const LOGIN_LINK = /^authorize url: (https:\/\/\S+)[ \t]*$/u

type LocalizedText = { en: string; zh: string }
const text = (en: string, zh: string): LocalizedText => ({ en, zh })

export type TencentMeetingAccountState =
  | { state: 'unchecked' | 'not-installed' | 'signed-out' }
  | { state: 'connected'; userName?: string }

const COPY = {
  title: text('Tencent Meeting account', '腾讯会议账号'),
  hint: text(
    "The Tencent Meeting account is shared with tmeet in this computer's terminal. Turning the plugin off does not sign it out.",
    '腾讯会议账号与这台电脑终端里的 tmeet 共用；关闭插件不会退出登录。',
  ),
  activation: {
    title: text('Connect your Tencent Meeting account', '连接腾讯会议账号'),
    body: text('The Tencent Meeting plugin is on. Connect your Tencent Meeting account to use it in conversations.', '腾讯会议插件已开启。连接你的腾讯会议账号后，就可以在对话中使用它。'),
    connect: text('Connect Tencent Meeting', '连接腾讯会议'),
  },
}

const T = {
  checking: text('Checking connection', '正在检查连接'),
  unavailable: text('Cannot confirm sign-in right now', '暂时无法确认登录状态'),
  detailDisconnected: text(
    'Sign in to Tencent Meeting to use meetings, recordings, minutes, meeting reports, and other features in conversations.',
    '登录腾讯会议账号后，就可以在对话中使用会议、录制、纪要和会议报告等功能。',
  ),
  detailUnavailable: text(
    'The existing sign-in is kept. Try again later.',
    '已保留现有登录，可以稍后重试。',
  ),
  detailMissing: text(
    'The Tencent Meeting CLI or skill could not be downloaded. Check that this computer can reach the npm registry and GitHub, then retry.',
    '没能下载腾讯会议 CLI 或技能，请确认这台电脑能访问 npm registry 和 GitHub，然后重试。',
  ),
  detailConnected: text(
    'Ask the agent to use Tencent Meeting directly in a conversation.',
    '可以在对话中直接请 Agent 使用腾讯会议。',
  ),
  actionConnect: text('Connect Tencent Meeting', '连接腾讯会议'),
  actionSignOut: text('Sign out', '退出登录'),
  actionRetry: text('Retry', '重试'),
  confirmSignOut: text(
    "This signs out tmeet, including tmeet in this computer's terminal.",
    '将退出 tmeet 的登录，这台电脑终端里的 tmeet 也会一起退出。',
  ),
}

export function parseTmeetStatus(stdout: string): TencentMeetingAccountState | null {
  if (/^[ \t]*Not logged in\./mu.test(stdout)) return { state: 'signed-out' }
  if (!/^Logged in$/mu.test(stdout)) return null
  if (/^[ \t]*RefreshToken:[ \t]+expired\b/mu.test(stdout)) return { state: 'signed-out' }
  const userName = /^[ \t]*UserName:[ \t]+(\S.*?)[ \t]*$/mu.exec(stdout)?.[1]
  return { state: 'connected', ...(userName === undefined ? {} : { userName }) }
}

async function check(control: any): Promise<TencentMeetingAccountState> {
  const result = await control.run('auth-status', ['auth', 'status'])
  const account = result.exitCode === 0 ? parseTmeetStatus(result.stdout) : null
  if (account === null) {
    throw new Error(`tencent-meeting: auth status exited with ${String(result.exitCode)} or printed an unknown status`)
  }
  control.publish(account)
  return account
}

async function perform(kind: string, control: any, _signal: AbortSignal): Promise<void> {
  if (kind === 'check') {
    await check(control)
    return
  }
  if (kind === 'sign-in') {
    control.stage('authorizing')
    const login = await control.run('auth-login', ['auth', 'login', '--no-browser'], {
      awaitsUser: true,
      onLine: (line: string) => {
        const link = LOGIN_LINK.exec(line)
        if (link !== null) control.offer(link[1])
      },
    })
    if (login.exitCode !== 0) throw new Error('tencent-meeting: auth login failed')
    control.stage('checking')
    if ((await check(control)).state !== 'connected') {
      throw new Error('tencent-meeting: auth login left no verified sign-in')
    }
    return
  }
  if (kind === 'sign-out') {
    control.stage('signing-out')
    if ((await check(control)).state === 'signed-out') return
    const logout = await control.run('auth-logout', ['auth', 'logout'])
    if (logout.exitCode !== 0) throw new Error('tencent-meeting: auth logout failed')
    await check(control)
    return
  }
  throw new Error(`tencent-meeting: unsupported operation ${kind}`)
}

function present(account: TencentMeetingAccountState) {
  switch (account.state) {
    case 'unchecked':
      return { phase: 'checking', detail: T.checking, buttons: [] }
    case 'not-installed':
      return {
        phase: 'unavailable',
        detail: T.detailMissing,
        buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' }, label: T.actionRetry }],
      }
    case 'signed-out':
      return {
        phase: 'disconnected',
        detail: T.detailDisconnected,
        buttons: [{ id: 'connect', action: { kind: 'start', operation: 'sign-in' }, label: T.actionConnect }],
        activation: { operation: 'sign-in' },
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

function safeExecutable(ctx: any): string {
  return tmeetCliExecutablePath(ctx.dataDir)
}

export function activate(ctx: any): void {
  const guides = ctx.upstreamSkills.register({
    name: 'tencent-meeting',
    entry: ENTRY,
    set: TMEET_SKILLS,
  })
  ctx.contributions.register('skills', {
    id: `${ctx.pluginId}:skills:tencent-meeting`,
    list: () => {
      const skill = guides.entrySkill()
      return {
        namespace: 'tencent-meeting',
        ...(skill === null ? {} : { skills: [skill] }),
      }
    },
    describe: () => ({ name: 'Tencent Meeting guides', tags: ['tencent-meeting'] }),
  })
  ctx.cliAccounts.register({
    name: 'tencent-meeting',
    cli: { product: 'Tencent Meeting', program: PROGRAM, executable: () => safeExecutable(ctx) },
    prepare: {
      phase: 'downloading',
      unprepared: { state: 'not-installed' },
      ready: () => isTmeetCliInstalled(safeExecutable(ctx)) && guides.installed(),
      async run(signal: AbortSignal) {
        await ensureTmeetCli({ dataDir: ctx.dataDir, signal, log: ctx.log })
        await guides.install(signal)
        ctx.contributions.refresh()
      },
    },
    account: { state: 'unchecked' },
    check: 'check',
    cancellable: ['downloading', 'authorizing'],
    authorizationHosts: ['meeting.tencent.com'],
    operations: () => ['check', 'sign-in', 'sign-out'],
    copy: COPY,
    present,
    perform,
  })
}
