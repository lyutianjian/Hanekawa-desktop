import { button } from './controls.js'
import { el } from './dom.js'
import { followPointer, rovingFocus } from './focus.js'
import { createPresence } from './presence.js'
import type { TaskMenus } from './taskSelect.js'

function timeColumn(label: string, count: number, initial: string, choose: () => void) {
  const list = el('div', 'st-time-list')
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', label)
  let value = initial
  const rows = Array.from({ length: count }, (_, index) => {
    const text = String(index).padStart(2, '0')
    const row = button('settings-menu-item', text, text + label, () => {
      mark(rows[Number(value)], false)
      value = text
      mark(row, true)
      choose()
    })
    row.tabIndex = -1
    row.setAttribute('role', 'option')
    mark(row, text === value)
    list.appendChild(row)
    return row
  })

  function mark(row: HTMLButtonElement, selected: boolean) {
    row.classList.toggle('active', selected)
    row.setAttribute('aria-selected', String(selected))
  }

  list.addEventListener('keydown', event => rovingFocus(event, rows, true, choose))
  followPointer(list, '.settings-menu-item')
  return {
    node: el('div', 'st-time-column', el('div', 'st-muted', label), list),
    get value() { return value },
    reveal() {
      const row = rows[Number(value)]
      list.scrollTop = row.offsetTop - list.offsetTop - (list.clientHeight - row.offsetHeight) / 2
    },
    focus() { rows[Number(value)].focus() },
  }
}

export function taskTimePicker(menus: TaskMenus, initial: string) {
  const [hour, minute] = initial.split(':')
  const hours = timeColumn('时', 24, hour, () => {
    update()
    minutes.focus()
  })
  const minutes = timeColumn('分', 60, minute, () => {
    update()
    menus.close()
  })
  const panel = el('div', 'settings-menu st-time-menu', hours.node, minutes.node)
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '执行时间')
  const presence = createPresence(panel, { direction: 'drop' })
  const trigger = button('settings-pill', initial, '执行时间', () => toggle(), { trailingIcon: 'clock' })
  trigger.setAttribute('aria-haspopup', 'dialog')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute('aria-label', '执行时间 ' + initial)
  const node = el('div', 'settings-menu-shell anchored-select st-select st-time', trigger, panel)
  const toggle = menus.bind(node, open => {
    const returning = !open && panel.contains(document.activeElement)
    trigger.classList.toggle('open', open)
    trigger.setAttribute('aria-expanded', String(open))
    presence.set(open)
    if (open) {
      hours.reveal()
      minutes.reveal()
      hours.focus()
    } else if (returning) trigger.focus()
  })

  function selectedTime() {
    return hours.value + ':' + minutes.value
  }

  function update() {
    const value = selectedTime()
    trigger.querySelector('.btn-label')!.textContent = value
    trigger.setAttribute('aria-label', '执行时间 ' + value)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  }

  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown') return
    event.preventDefault()
    if (trigger.classList.contains('open')) hours.focus()
    else toggle()
  })
  panel.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'ArrowLeft') hours.focus()
    else minutes.focus()
  })

  return { node, get value() { return selectedTime() } }
}
