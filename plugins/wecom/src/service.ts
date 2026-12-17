// Official WeCom CLI connector plugin.
//
// The host provides CLI account operations, the bounded process runner, the
// Plugin Center account UI, and pinned upstream-skill download/cache. This
// plugin pins the WeCom CLI binary package, maps its auth commands to account
// states, and exposes the packaged entry skill + downloaded guides.

import { fileURLToPath } from 'node:url'
import {
  ensureWecomCli,
  isWecomCliInstalled,
  wecomCliExecutablePath,
} from './wecom-cli.js'

export const WECOM_SKILLS = {
  repository: 'WecomTeam/wecom-cli',
  commit: '078e7e10c2c815734892d60b915f155d39e6687b',
  directory: 'skills',
  exclude: [],
  license: 'LICENSE',
  bytes: 2_021_517,
  sha256: '213495df5c3a7285cd8f6e956bea9f9be8b325315acb189774438c371e017e67',
}

const PROGRAM = 'wecom-cli'
const ENTRY = fileURLToPath(new URL('../skills/wecom/SKILL.md', import.meta.url))
const STATUS_LINE = /^Status:[ \t]*(authorized|unauthorized)[ \t]*$/mu
const BOT_LINE = /^Bot ID:[ \t]*(\S+)[ \t]*$/mu
const AUTHORIZATION_LINK = /^\s*(https:\/\/\S+)\s*$/u

type AccountState =
  | { state: 'unchecked' | 'not-installed' | 'unauthorized' }
  | { state: 'authorized'; botId?: string }

type LocalizedText = { en: string; zh: string }

const text = (en: string, zh: string): LocalizedText => ({ en, zh })

const COPY = {
  title: text('WeCom authorization', '企业微信授权'),
  hint: text(
    "The authorization is shared with wecom-cli in this computer's terminal. Turning the plugin off does not revoke it.",
    '授权与这台电脑终端里的 wecom-cli 共用；关闭插件不会解除授权。',
  ),
  activation: {
    title: text('Connect WeCom', '连接企业微信'),
    body: text('The WeCom plugin is on. Scan a QR code to authorize it, then use it in conversations.', '企业微信插件已开启。扫码授权后，就可以在对话中使用它。'),
    connect: text('Connect WeCom', '连接企业微信'),
  },
}

const STATE_TEXT = {
  checking: text('Checking authorization', '正在检查授权'),
  connected: text('Authorized', '已授权'),
  disconnected: text('Not authorized', '未授权'),
  unavailable: text('Cannot read authorization right now', '暂时无法读取授权状态'),
  detailDisconnected: text(
    'Scan a QR code with WeCom to bind a smart bot. After that, you can use WeCom docs, calendar, meetings, to-dos, messages, and other features through this bot in conversations.',
    '用企业微信扫码绑定一个智能机器人。授权后，可以在对话中通过这个机器人使用企业微信的文档、日程、会议、待办和消息等功能。',
  ),
  detailUnavailable: text(
    'The wecom-cli authorization could not be read. Try again later.',
    '没能读取 wecom-cli 的授权状态，可以稍后重试。',
  ),
  detailMissing: text(
    'The WeCom CLI or skills could not be downloaded. Check that this computer can reach the npm registry and GitHub, then retry.',
    '没能下载企业微信 CLI 或技能，请确认这台电脑能访问 npm registry 和 GitHub，然后重试。',
  ),
  detailConnected: text(
    'Ask the agent to use WeCom directly in a conversation.',
    '可以在对话中直接请 Agent 使用企业微信。',
  ),
  actionConnect: text('Connect WeCom', '连接企业微信'),
  actionRebind: text('Change bot', '更换机器人'),
  confirmRebind: text(
    'You will scan a QR code to bind another smart bot. It replaces the bot that wecom-cli on this computer is bound to, including the wecom-cli in your terminal.',
    '将重新扫码绑定一个智能机器人，替换这台电脑上 wecom-cli 当前绑定的机器人，终端里的 wecom-cli 也一起更换。',
  ),
  actionRetry: text('Retry', '重试'),
}

export function parseAuthShow(stdout: string): AccountState | null {
  const state = STATUS_LINE.exec(stdout)?.[1]
  if (state !== 'authorized' && state !== 'unauthorized') return null
  if (state === 'unauthorized') return { state: 'unauthorized' }
  const botId = BOT_LINE.exec(stdout)?.[1]
  return { state: 'authorized', ...(botId === undefined ? {} : { botId }) }
}

function present(account: AccountState) {
  switch (account.state) {
    case 'unchecked':
      return { phase: 'checking', detail: STATE_TEXT.checking, buttons: [] }
    case 'not-installed':
      return {
        phase: 'unavailable',
        detail: STATE_TEXT.detailMissing,
        buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' }, label: STATE_TEXT.actionRetry }],
      }
    case 'unauthorized':
      return {
        phase: 'disconnected',
        detail: STATE_TEXT.detailDisconnected,
        buttons: [{ id: 'connect', action: { kind: 'start', operation: 'connect' }, label: STATE_TEXT.actionConnect }],
        activation: { operation: 'connect' },
      }
    case 'authorized':
      return {
        phase: 'connected',
        detail: account.botId === undefined
          ? STATE_TEXT.detailConnected
          : text(`Bound bot: ${account.botId}`, `已绑定机器人：${account.botId}`),
        buttons: [{
          id: 'rebind',
          action: { kind: 'start', operation: 'connect' },
          label: STATE_TEXT.actionRebind,
          confirm: STATE_TEXT.confirmRebind,
        }],
      }
  }
}

async function check(control: any): Promise<AccountState> {
  const result = await control.run('auth-status', ['auth', 'show'])
  const account = result.exitCode === 0 ? parseAuthShow(result.stdout) : null
  if (account === null) {
    throw new Error('wecom: auth show failed or printed an unknown status')
  }
  control.publish(account)
  return account
}

async function perform(kind: string, control: any, _signal: AbortSignal): Promise<void> {
  if (kind === 'check') {
    await check(control)
    return
  }
  if (kind !== 'connect') throw new Error(`wecom: unsupported operation ${kind}`)
  control.stage('authorizing')
  const init = await control.run('auth-init', ['auth', 'init', '--noninteractive', '--no-browser'], {
    awaitsUser: true,
    onLine: (line: string) => {
      const link = AUTHORIZATION_LINK.exec(line)
      if (link !== null) control.offer(link[1])
    },
  })
  if (init.exitCode !== 0) throw new Error('wecom: auth init failed')
  control.stage('checking')
  const account = await check(control)
  if (account.state !== 'authorized') throw new Error('wecom: auth init left no authorization')
}

export function activate(ctx: any): void {
  const executable = () => wecomCliExecutablePath(ctx.dataDir)
  const guides = ctx.upstreamSkills.register({
    name: 'wecom',
    entry: ENTRY,
    set: WECOM_SKILLS,
  })

  ctx.contributions.register('skills', {
    id: `${ctx.pluginId}:skills:wecom`,
    list: () => {
      const skill = guides.entrySkill()
      return {
        namespace: 'wecom',
        ...(skill === null ? {} : { skills: [skill] }),
      }
    },
    describe: () => ({ name: 'WeCom guides', tags: ['wecom'] }),
  })

  ctx.cliAccounts.register({
    name: 'wecom',
    cli: { product: 'WeCom', program: PROGRAM, executable, scripts: true },
    prepare: {
      phase: 'downloading',
      unprepared: { state: 'not-installed' },
      ready: () => isWecomCliInstalled(executable()) && guides.installed(),
      async run(signal: AbortSignal) {
        await ensureWecomCli({ dataDir: ctx.dataDir, signal, log: ctx.log })
        await guides.install(signal)
        ctx.contributions.refresh()
      },
    },
    account: { state: 'unchecked' },
    check: 'check',
    cancellable: ['downloading', 'authorizing'],
    authorizationHosts: ['work.weixin.qq.com'],
    operations: () => ['check', 'connect'],
    copy: COPY,
    present,
    perform,
  })
}
