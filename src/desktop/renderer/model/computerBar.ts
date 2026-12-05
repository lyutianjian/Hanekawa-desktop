import type { WireComputerBinding } from '../../shellProtocol.js'

export function computerBarView(lane: string | undefined, bindings: readonly WireComputerBinding[], pending: ReadonlySet<string>) {
  return bindings.filter(b => b.lane === lane).map(b => ({
    appId: b.appId,
    label: b.takenOver ? `已暂停控制（用户接管） · ${b.appName}` : b.active ? `正在控制：${b.appName}` : `已连接：${b.appName}`,
    pending: pending.has(b.appId),
  }))
}
