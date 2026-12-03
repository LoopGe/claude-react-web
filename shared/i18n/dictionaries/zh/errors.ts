// 错误文案（结构化错误通道）。
//
// 键集合与 en 一一对应：服务端仍发送英文 prose（日志、CLI、以及只读 message 的
// 调用方），客户端按结构化 `code` 查这里渲染本地化标题/提示；未知 code 回落到
// 服务端原文。

import type { ErrorsKey } from '../en/errors'

export const zh = {
  'control.connectionClosed.title': '服务器连接已断开',
  'control.connectionClosed.hint':
    '服务器进程可能启动失败、崩溃或已退出。如果它从未连接成功，常见原因是 registry 凭据失效（npm E401）、包拉取失败，或命令不存在——在终端里手动执行该服务器的启动命令，会显示真正的错误。',
  'control.timeout.title': '连接超时',
  'control.timeout.hint':
    '服务器没有在预期时间内响应——可能启动较慢，或网络链路不通。可以先点重连，或在终端里执行该服务器的启动命令排查。',
  'control.spawnFailure.title': '无法启动服务器命令',
  'control.spawnFailure.hint':
    '命令无法被拉起——请检查命令名、参数，以及该可执行文件是否在 PATH 上。',
} satisfies Record<ErrorsKey, string>
