// 资源窗格外壳：模态标签栏、在系统浏览器中打开，以及快照差异正文。
// 属于某个功能命名空间的资源正文（文件预览、任务、子代理）保留自己的键；
// 这张表只负责共享外壳。

import type { ResourcesKey } from '../en/resources'

export const zh = {
  'modal.aria': '资源预览',
  'modal.openResources': '打开的资源',
  'modal.closeTab': '关闭{label}',
  'modal.download': '下载文件',
  'modal.openInBrowser': '在系统浏览器中打开',
  'modal.openBrowserFailed': '无法在系统浏览器中打开：{error}',
  'modal.invalidAddress': '无法打开此地址。',
  'diff.loading': '正在加载差异…',
  'diff.binary': '（二进制文件）',
  'diff.loadFailed': '加载差异失败。',
  'preview.show': '显示资源预览',
  'preview.hide': '隐藏资源预览',
  'preview.noneOpen': '此面板中没有打开的资源预览',
  'preview.openCount': '{label}（已打开 {count} 个）',

  'snapshot.title': '自这条消息以来的变更',
  'snapshot.refreshAria': '刷新快照差异',
  'snapshot.refresh': '刷新',
  'snapshot.loading': '正在加载变更…',
  'snapshot.empty': '此锚点没有文件变更。',
  'snapshot.changedFiles': '变更的文件',
  'snapshot.loadFailed': '无法加载快照差异。',
  'snapshot.truncated': '补丁已被服务器截断——回退预览省略了尾部。',
  'snapshot.binary': '（二进制或空变更）',
} satisfies Record<ResourcesKey, string>