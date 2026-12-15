import type { PermissionKey } from '../en/permission'

export const zh = {
  'header.title': '需要工具权限',
  'headline.default': '助手请求使用 {tool}',
  'headline.intent': '是否允许{description}？',

  'mcp.serverLabel': 'MCP 服务器：{name}（{source}）',
  'mcp.viaInProcess': '来自 {name}（进程内）',
  'mcp.via': '来自 {name}（{source}）',

  'preview.command': '命令',
  'preview.file': '文件',
  'preview.path': '路径',
  'preview.url': 'URL',
  'preview.pattern': '匹配模式',
  'preview.why': '目的',

  'raw.show': '显示原始输入',
  'raw.hide': '隐藏原始输入',

  'suppress.alwaysAllow': '此请求不提供会话级允许。',

  'escalation.title': '一次性沙箱升权',
  'escalation.reason': '理由',
  'escalation.note': '批准后本次调用将在工作区沙箱外执行，仅对本次调用生效。',

  'allow.once': '允许一次',
  'allow.session': '本会话内允许',
  'allow.sessionHint': '在本次会话内应用建议的允许规则',
  'deny.label': '拒绝',
  'deny.hint': '拒绝会向模型返回一条消息——它会继续思考，但不会执行此工具。',
} satisfies Record<PermissionKey, string>
