import type { WireComputerBinding } from '../shellProtocol.js'

export type ComputerBindingState = 'executing' | 'takenOver' | 'locked' | 'bound'

export function computerBindingState(binding: WireComputerBinding): ComputerBindingState {
  if (binding.pausedReason === 'locked') return 'locked'
  if (binding.takenOver) return 'takenOver'
  return binding.executing ? 'executing' : 'bound'
}

export const COMPUTER_STATE_LABELS: Record<ComputerBindingState, string> = {
  locked: '锁屏暂停',
  takenOver: '由你操作',
  executing: '正在操作',
  bound: '已连接',
}

export function computerBindingTitle({ appName, windowTitle }: WireComputerBinding): string {
  return windowTitle && windowTitle !== appName ? `${appName}\n${windowTitle}` : appName
}
