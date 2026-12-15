import { createMenuGroup, pillSelect } from './controls.js'
import { el } from './dom.js'
import { icon, type IconName } from './icons.js'

export type TaskMenus = ReturnType<typeof createTaskMenus>
export type TaskSelect = TaskMenus['select']

export function createTaskMenus() {
  const { bind, close } = createMenuGroup()

  function select(ariaLabel: string, options: Record<string, string>, initial = '', symbol?: IconName, titles?: ReadonlyMap<string, string>) {
    const choices = Object.entries(options).map(([value, label]) => ({ value, label }))
    const node = el('div', 'settings-menu-shell anchored-select st-select')
    let value = initial
    const toggle = bind(node, paint)

    function paint(open: boolean) {
      pillSelect({
        ariaLabel, choices, value, open, enabled: choices.length > 0,
        onToggle: toggle,
        onChange(next) {
          value = next
          close()
          node.dispatchEvent(new Event('input', { bubbles: true }))
        },
        onFirstItem(first) {
          const rows = node.querySelectorAll<HTMLButtonElement>('.settings-menu-item')
          const index = choices.findIndex(choice => choice.value === value)
          if (titles) rows.forEach((row, i) => { row.title = titles.get(choices[i].value)! })
          for (const row of rows) row.tabIndex = -1
          const selected = rows[index] ?? first
          selected.focus()
        },
        onCloseFocus: trigger => trigger.focus(),
      }, node)
      const title = titles?.get(value)
      if (title) node.querySelector('button')!.title = title
    }

    paint(false)
    const trigger = node.querySelector('button')!
    if (symbol) trigger.prepend(icon(symbol))
    return {
      node,
      get value() { return value },
      reset() {
        value = initial
        paint(false)
      },
      focus() { trigger.focus() },
    }
  }

  return { select, bind, close }
}
