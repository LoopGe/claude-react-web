// 应用级一次性结构化输出对话框（提示词 + JSON Schema 运行）。
// 与会话无关，因此不放进 chat 或任何会话界面。

import type { StructuredKey } from '../en/structured'

export const zh = {
  'dialog.title': '结构化输出',
  'prompt.label': '提示词',
  'prompt.placeholder': '例如：列出此仓库中的所有 API 端点…',
  'schema.label': 'JSON Schema',
  'schema.mustBeObject': 'schema 必须是 JSON 对象',
  'advanced.show': '显示高级选项',
  'advanced.hide': '隐藏高级选项',
  'field.model': '模型',
  'field.cwd': '工作目录',
  'field.maxTurns': '最大回合数',
  'field.defaultPlaceholder': '（默认）',
  'field.unsetPlaceholder': '（未设置）',
  'mode.label': '权限模式',
  'mode.default': '默认（读取：自动允许，高风险：拒绝）',
  'mode.acceptEdits': '接受编辑',
  'mode.dontAsk': '不询问（除非预先批准，否则拒绝）',
  'mode.auto': '自动（模型分类器）',
  'mode.bypass': '绕过权限（危险）',
  'result.label': '结果',
  'result.copied': '已复制',
  'result.noOutput': '（无输出）',
  'result.turns': '回合：{count}',
  'result.cost': '费用：${cost}',
  'run.running': '运行中…',
  'run.run': '运行',
  'error.retries': '智能体无法生成符合 JSON Schema 的输出（已达重试上限）。',
  'error.maxTurns': '运行超过了回合上限。',
  'error.execution': '运行在执行过程中失败。',
} satisfies Record<StructuredKey, string>