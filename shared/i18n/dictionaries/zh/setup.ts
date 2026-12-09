import type { SetupKey } from '../en/setup'

export const zh = {
  'welcome.title': '欢迎使用 Claude Web',

  'shared.retry': '重试',
  'shared.cliSettingsFile': 'CLI 配置文件',
  'status.importing': '正在导入…',
  'status.imported': '已导入',
  'status.exists': '已存在',
  'status.failed': '失败',

  // ── 向导外壳 ──
  'progress.label': '配置进度',
  'progress.counter': '第 {ordinal} 步，共 {total} 步',
  'progress.aria': '第 {ordinal} 步，共 {total} 步：{title}（{state}）',
  'progress.state.current': '当前步骤',
  'progress.state.visited': '已完成',
  'progress.state.locked': '未解锁',
  'wizard.optional': '（可选）',

  'step.subtitle.1': '配置你的 Anthropic API 凭证以开始使用。',
  'step.subtitle.2': '选择新建会话中可用的模型。',
  'step.subtitle.3': '从 Claude CLI 配置中导入 MCP 服务器。',
  'step.subtitle.4': '决定一轮对话完成后如何通知你。',
  'step.subtitle.5': '选择用于检查更新的 npm 源。',
  'step.subtitle.6': '登录时自动运行 Claude Web。',
  'step.subtitle.7': '已准备就绪 —— 打开你的第一个会话。',

  // ── 第 1 步：令牌与 Base URL ──
  'token.label': '认证令牌',
  'token.hintPrefix': '你的 Anthropic API 密钥，可在以下地址获取：',
  'token.show': '显示',
  'token.hide': '隐藏',
  'token.showHint': '显示令牌',
  'token.hideHint': '隐藏令牌',
  'token.prefilledPrefix': '预填自',
  'token.prefilledSuffix': '，可修改以覆盖。',
  'token.alreadyPrefix': '已从此处配置了密钥：',
  'token.alreadySuffix': '。输入新令牌即可覆盖。',
  'token.required': '必须填写认证令牌',
  'token.requiredFix': '必须填写认证令牌 —— 请回到第 1 步重新填写。',

  'baseUrl.label': '基础 URL',
  'baseUrl.hintPrefix': '使用代理或中转时，可覆盖 API 端点。默认为',

  // ── 第 2 步：模型 ──
  // 编辑器自身的词汇（标题 / 提示 / 添加 / 摘要 / 提交 / 默认项）在 common：
  // 配置档页签用的是同一套控件。这里只留向导独有的预填句。
  'models.prefilledPrefix': '预填自',
  'models.prefilledSuffix': '（ANTHROPIC_DEFAULT_*_MODEL），可修改以覆盖。',
  'models.laterHint': '之后可在全局设置面板中修改模型列表。',

  'errors.saveFailed': '保存配置失败',
  'errors.cliReadFailed': '读取 Claude CLI 配置失败',
  'errors.webReadFailed': '读取网页版 Claude Web 配置失败',
  'errors.noActiveCredential':
    '无法完成配置：服务端仍报告没有可用的凭证 —— 令牌未写入当前配置档。请在配置文件中修复当前配置档后重试。',

  // ── 第 3 步：MCP 导入 ──
  'mcp.title': 'MCP 服务器',
  'mcp.importHintPrefix': '导入 Claude CLI 中已配置的 MCP 服务器',
  'mcp.importHintSuffix': '。导入的服务器会被设为全局，对所有新建会话可用。',
  'mcp.reading': '正在读取 Claude CLI 配置…',
  'mcp.readFailed': '无法读取 Claude CLI 配置。',
  'mcp.empty': 'Claude CLI 配置中没有找到 MCP 服务器。之后可在全局设置面板中添加。',
  'mcp.importAll': '全部导入',
  'mcp.importAria': '导入 {name}',
  'mcp.laterHint': '随时可在全局设置面板中管理 MCP 服务器。',

  // ── 第 4 步：通知 ──
  'notifications.label': '桌面通知',
  'notifications.hint': '当本标签页处于后台、助手完成一轮回复时通知你。',
  'notifications.blocked': '通知已被阻止。请在浏览器的站点设置中允许通知，然后重新加载。',
  'notifications.toggleAria': '开关桌面通知',
  'notifications.enabled': '已开启',
  'notifications.disabled': '已关闭',
  'notifications.bellHint': '随时可通过页头的铃铛图标开关。',

  // ── 第 5 步：更新源 ──
  'updates.label': '更新源',
  'updates.hintPrefix': '用于探测',
  'updates.hintSuffix': '这个 dist-tag 的 npm 源，以判断 Claude Web 是否有新版本。留空则关闭更新检查。',
  'updates.urlHint': '请先填写源地址。',
  'updates.checking': '检查中…',
  'updates.checkNow': '立即检查',
  'updates.unreachable': '无法连接该源：{error}',
  'updates.disabledMsg': '更新检查已关闭（源地址为空）。',
  'updates.reachable': '可访问 —— 最新版本 {version}',
  'updates.laterHint': '之后可在全局设置面板的「关于」标签页中修改。',

  // ── 第 6 步：开机自启（仅 Web 宿主） ──
  'autostart.label': '开机自启（守护进程）',
  'autostart.hint':
    '登录时自动运行 Claude Web，在后台受监护 —— 没有终端窗口，崩溃后会自动重启。随时可在「设置 → 服务器」中修改。',
  'autostart.switch': '登录时自动运行',
  'autostart.unsupported': '当前平台不支持开机自启。',
  'autostart.warn': '无法启用开机自启：{error} —— 之后可在“设置 → 服务器”中启用。',

  // ── 最后一步 ──
  'finish.label': '一切就绪',
  'finish.hintPrefix': '创建第一个会话即可开始对话。之后可以把文件夹拖到',
  'finish.newSessionRef': '+ 新建会话',
  'finish.hintMiddle': '按钮上预填工作目录，或随时按',
  'finish.hintSuffix': '。',
  'finish.tokenMissing': '缺少认证令牌 —— 请点击上方的第 1 步修复。',

  // ── 页脚 ──
  'footer.back': '上一步',
  'footer.next': '下一步',
  'footer.skip': '跳过',
  'footer.finish': '完成',
  'footer.create': '创建新会话',
  'footer.saving': '正在保存…',

  // ── 桌面预检屏：从网页版导入 ──
  'web.subtitle': '从网页版导入你现有的 Claude Web 配置。',
  'web.reading': '正在读取网页版的 Claude Web 配置…',
  'web.readFailed': '无法读取网页版的 Claude Web 配置。',
  'web.nothing.title': '网页版没有可导入的内容。',
  'web.nothing.hint': '你可以继续手动配置本应用 —— 这里没有可导入的东西。',
  'web.fromLabel': '来自网页版',
  'web.importFailed': '导入失败',
  'web.importCredentials': '导入凭证',
  'web.importSelected': '导入所选（{count}）',
  'web.selectAll': '全选可导入项',
  'web.clearSelection': '清除选择',
  'web.readFromPrefix': '读取自',
  'web.readFromSuffix': '。导入的内容都会复制到本应用，网页版不受影响。',

  'credentials.label': '凭证与模型（{count}）',
  'credentials.hint': '令牌与模型列表会复制到本应用的当前配置档。',
  'credentials.meta': '凭证 + 模型',
  'credentials.modelCount.one': '{count} 个模型',
  'credentials.modelCount.other': '{count} 个模型',
  'credentials.emptyProfile': '该配置档没有可复制的令牌或模型列表。',
  'credentials.unavailable': '凭证不可用：{error}',

  'mcp.label': 'MCP 服务器（{count}）',
  'mcp.hint': '导入的服务器会被设为全局，对所有新建会话可用。',
  'mcp.env': '环境变量：{keys}',
  'mcp.unavailable': 'MCP 服务器不可用：{error}',

  'marketplaces.label': '插件市场（{count}）',
  'marketplaces.hint': '导入的插件市场会连同其已启用的插件一起复制到本应用。',
  'marketplaces.plugins.one': '{count} 个插件',
  'marketplaces.plugins.other': '{count} 个插件',
  'marketplaces.cloneMissing': '缺少本地克隆',
  'marketplaces.unavailable': '插件市场不可用：{error}',
} satisfies Record<SetupKey, string>
