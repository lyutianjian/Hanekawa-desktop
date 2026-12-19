export interface ComputerStep {
  readonly operation: string
  readonly input: Readonly<Record<string, unknown>>
}

export function computerObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function computerText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function readComputerStep(value: unknown): ComputerStep | undefined {
  const fields = computerObject(value)
  if (!fields) return undefined
  const { operation, ...input } = fields
  if (typeof operation === 'string' && operation.length > 0) return { operation, input }
}

export function computerActionLabel({ operation, input }: ComputerStep, resolvedApp?: string): { verb: string; target: string } {
  const app = resolvedApp ?? computerText(input.app)
  const ref = shortRef(input.ref)
  const point = coordinates(input.x, input.y)
  switch (operation) {
    case 'status': return label('检查桌面权限')
    case 'list_apps': return label('枚举桌面应用')
    case 'bind': return label('连接', app)
    case 'launch': return label('启动', app)
    case 'get_state': return label(input.includeScreenshot === true ? '查看并截取' : '查看', app)
    case 'read_content': return label('阅读界面内容', app)
    case 'find': return label('查找界面元素', app)
    case 'read_page': return label('续读界面元素', app)
    case 'read_text': return label('续读文本', [app, ref].filter(Boolean).join(' · '))
    case 'screenshot': return label('截取窗口', app)
    case 'wait_for': return label('等待界面就绪', app)
    case 'click': {
      const target = computerObject(input.target)
      return label('点击', [app, excerpt(target?.rowText), excerpt(target?.label) ?? ref].filter(Boolean).join(' · '))
    }
    case 'click_at': {
      let verb = '点击坐标'
      if (input.button === 'right') verb = '右键点击'
      else if (input.button === 'middle') verb = '中键点击'
      else if (input.clickCount === 2) verb = '双击'
      else if (input.clickCount === 3) verb = '三击'
      return label(verb, point)
    }
    case 'move': return label('悬停', ref ?? point)
    case 'drag': {
      const from = coordinates(input.fromX, input.fromY)
      const to = coordinates(input.toX, input.toY)
      return label('拖拽', from && to ? `${from} → ${to}` : undefined)
    }
    case 'scroll': {
      const direction = computerText(input.direction)
      const word = direction && Object.hasOwn(DIRECTIONS, direction) ? DIRECTIONS[direction] : undefined
      return label(word ? `向${word}滚动` : '滚动', app ?? ref ?? point)
    }
    case 'type_text': return label('输入文本', excerpt(input.text))
    case 'set_value': return label('填入内容', excerpt(input.value))
    case 'paste': return label(input.format === 'html' ? '粘贴富文本' : '粘贴文本', app)
    case 'press_key': return label('按下快捷键', keyLabel(input.key))
    case 'select_text': {
      const selection = computerObject(input.selection)
      const text = excerpt(selection?.text)
      if (selection?.selectionType === 'cursor_before') return label('移到文本前', text)
      if (selection?.selectionType === 'cursor_after') return label('移到文本后', text)
      return label('选择文本', text ?? textRange(selection))
    }
    case 'focus': return label('聚焦控件', ref)
    case 'perform_action': return label('执行控件动作', computerText(input.action))
    case 'batch': {
      if (!Array.isArray(input.steps)) return label('执行桌面操作', app)
      const count = input.steps.length
      return app ? label(`在 ${app} 中执行`, `${count} 步操作`) : label('执行', `${count} 步桌面操作`)
    }
    case 'release': return label('释放控制', app)
    default: return label('操作电脑', app)
  }
}

const DIRECTIONS: Record<string, string> = { up: '上', down: '下', left: '左', right: '右' }
const KEY_NAMES: Record<string, string> = {
  cmd: '⌘', command: '⌘', super: '⌘', meta: '⌘', super_l: '⌘', super_r: '⌘',
  alt: '⌥', option: '⌥', alt_l: '⌥', alt_r: '⌥',
  ctrl: '⌃', control: '⌃', control_l: '⌃', control_r: '⌃',
  shift: '⇧', shift_l: '⇧', shift_r: '⇧',
  return: '↩', enter: '↩', tab: '⇥', escape: 'Esc', esc: 'Esc', space: '空格',
  left: '←', right: '→', up: '↑', down: '↓', backspace: '⌫', delete: '⌦',
}

function keyLabel(key: unknown): string | undefined {
  return computerText(key)?.split('+').map(part => {
    const name = part.trim().toLowerCase()
    return Object.hasOwn(KEY_NAMES, name) ? KEY_NAMES[name] : name.toUpperCase()
  }).join('')
}

function label(verb: string, target = '') {
  return { verb, target }
}

function shortRef(value: unknown): string | undefined {
  const ref = computerText(value)?.match(/(?:^|:|#)(e\d+)$/)?.[1]
  if (ref) return `#${ref}`
}

function coordinates(x: unknown, y: unknown): string | undefined {
  if (typeof x === 'number' && typeof y === 'number') return `(${x}, ${y})`
}

function textRange(selection: Record<string, unknown> | undefined): string | undefined {
  if (typeof selection?.start === 'number' && typeof selection.length === 'number')
    return `${selection.start}–${selection.start + selection.length}`
}

function excerpt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const chars = [...value.replace(/\s+/g, ' ').trim()]
  return `“${chars.length > 24 ? `${chars.slice(0, 23).join('')}…` : chars.join('')}”`
}
