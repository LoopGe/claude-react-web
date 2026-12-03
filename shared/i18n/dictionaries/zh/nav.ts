import type { NavKey } from '../en/nav'

// Left column + session context menu.
//
// `…Suffix` keys are phrased so the number the component renders in its own
// styled span reads naturally in front of them ("3 个会话"). They carry no
// `{count}` on purpose — see the English table.

export const zh = {
  'strip.allSessions': '全部会话',
  'strip.create': '新建',

  'newButton.label': '+ 新建',
  'newButton.hint': '新建会话、默认会话或分组 · 把文件夹拖到这里可预填工作目录 · Alt+N 打开新建会话',
  'newButton.title': '新建会话、默认会话或分组',

  'plugins.open': '插件中心',
  'plugins.hint': '安装、启用和配置应用插件',

  'filter.label': '筛选会话',
  'filter.placeholder': '按标题 / 工作目录 / ID 筛选...',
  'filter.clear': '清除筛选',
  'filter.clearHint': '清除',

  'empty.none': '还没有会话。',
  'empty.noMatch': '没有与“{query}”匹配的会话。',
  'section.ungrouped': '未分组',

  'group.hover.expand': '展开 {name}',
  'group.hover.collapse': '收起 {name}',
  'group.hover.activate': '激活 {name}',
  'group.hover.contextHint': '右键可重命名 / 删除 / 调整顺序',

  'group.sessionsSuffix.one': '个会话',
  'group.sessionsSuffix.other': '个会话',
  'group.pendingSuffix.one': '个待确认权限',
  'group.pendingSuffix.other': '个待确认权限',
  'group.waitingSuffix.one': '个会话在等待后台子代理',
  'group.waitingSuffix.other': '个会话在等待后台子代理',
  'group.unreadSuffix.one': '条未读更新',
  'group.unreadSuffix.other': '条未读更新',

  'menu.rename': '重命名',
  'menu.fork': '从此处派生',
  'menu.newLikeThis': '以相同设置新建会话',
  'menu.groupFull.title': '分组已满',
  'menu.groupFull.message': '分组“{name}”已满（{count} 个会话）。新会话将不加入任何分组。是否继续？',
  'menu.groupFull.confirm': '不分组创建',
  'menu.restart': '重启',
  'menu.restart.title': '重启会话？',
  'menu.restart.message': '重启“{name}”？这会删除当前会话，并以相同设置新建一个。',
  'menu.restart.confirm': '重启',
  'menu.sleep': '休眠（释放资源）',
  'menu.moveUp': '上移',
  'menu.moveDown': '下移',
  'menu.removeFromGroup': '移出分组',
  'menu.moveToGroup': '移动到分组',
  'menu.copySessionId': '复制会话 ID',
  'menu.copyCwd': '复制工作目录',
  'menu.copySessionIdDone': '已复制会话 ID',
  'menu.copyCwdDone': '已复制工作目录',
  'menu.openIn': '打开方式',
  'menu.openFailed': '无法打开 {path}',
  'menu.closePanel': '关闭面板',
  'menu.delete': '删除会话',
  'menu.delete.title': '删除会话？',
  'menu.delete.message': '删除“{name}”？',
  'menu.delete.hint': '这会从磁盘永久移除该对话。',
  'menu.delete.confirm': '删除',
} satisfies Record<NavKey, string>
