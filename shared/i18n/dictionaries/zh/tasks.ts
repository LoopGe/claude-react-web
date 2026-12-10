// 后台任务面板、其输出/结果区以及任务资源页。
//
// `panel.*` 是浮层外壳，`row.*` 是一行任务，`output.*` 是字节输出区，
// `result.*` 是分页的终止结果，`resource.*` 是任务标签页。

import type { TasksKey } from '../en/tasks'

export const zh = {
  'panel.aria': '任务',
  'panel.title': '任务',
  'panel.running': '{count} 个运行中',
  'panel.idle': '空闲',
  'panel.ambientHint': 'CLI 自行运行的常驻任务——在此列出，但不计入活动计数',
  'panel.ambient': '+{count} 个常驻',
  'panel.empty': '还没有任务。模型启动的后台命令和子代理会显示在这里。',
  'panel.finished': '已完成',
  'panel.stopFailed': '停止任务：{message}',

  'row.background': '后台',
  'row.ambient': '常驻',
  'row.workerRestarted': '工作进程已重启',
  'row.openPreviewHint': '打开预览：{label}',
  'row.openPreviewAria': '打开任务预览',
  'row.transcriptHint': '查看磁盘转录：{label}',
  'row.transcriptAria': '查看子代理转录',
  'row.showOutput': '显示输出',
  'row.hideOutput': '隐藏输出',
  'row.watchOutput': '观看输出',
  'row.stopHint': '停止 {label}',

  'output.exit': '退出码 {code}',
  'output.streamingAria': '流式输出中',
  'output.live': '实时',
  'output.loadEarlier': '加载更早输出',
  'output.waiting': '正在等待输出…',
  'output.none': '没有捕获到输出。',
  'output.headDropped': '为保持视图有界，已丢弃开头部分。',
  'output.pruned': '为保持运行有界，已丢弃更早的输出。',
  'output.capReached': '未加载更早的输出——此面板最多保留 1 MiB。',
  'output.unavailableDormant': '会话已休眠——实时输出不可用，且没有找到已保存的输出或结果。',
  'output.unavailableRestarted': '实时输出不可用——该任务已在之前的服务进程中结束，且没有找到已保存的输出或结果。',
  'output.unavailableUnsupported': '此任务不支持实时输出。',
  'output.spoolFallback': '实时输出不可用，以下为已保存的运行输出。',
  'output.resultFallback': '实时输出不可用，以下为任务结果（可能被截断）。',

  'result.loading': '正在加载结果…',
  'result.previous': '上一页',
  'result.next': '下一页',
  'result.characters': '{start}–{end} / {total} 个字符',

  'resource.invalidAddress': '无法打开此地址。',
  'resource.notFound': '找不到任务——已完成任务最多保留 50 个，可能已被淘汰。',
  'resource.loading': '正在加载任务…',
  'resource.kindFallback': '任务',
  'resource.openAgent': '打开代理',
  'resource.lastTool': '最后工具：{name}',
  'resource.reason': '原因：{reason}',
  'resource.noOutput': '尚未记录输出。',
} satisfies Record<TasksKey, string>