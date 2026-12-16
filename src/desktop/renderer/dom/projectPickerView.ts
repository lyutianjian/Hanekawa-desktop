import {
  PROJECT_PICKER_CLEAR,
  PROJECT_PICKER_LABEL,
  projectPickerSignature,
  type ProjectPickerIntent,
  type ProjectPickerView,
} from '../model/projectPicker.js'
import { el, replace } from './dom.js'
import { createPickerPopover } from './pickerPopover.js'
import { button } from './controls.js'
import { icon } from './icons.js'

export interface ProjectPickerDom {
  render(view: ProjectPickerView): void
  focusPanel(): void
}

export function createProjectPickerView(
  container: HTMLElement,
  onIntent: (intent: ProjectPickerIntent) => void,
  onKey: (chord: { key: string; ctrlKey: boolean; metaKey: boolean }) => boolean,
): ProjectPickerDom {
  const search = el('input', 'project-picker-input')
  // An unmatched search must never submit the surrounding message form on Enter.
  search.setAttribute('form', '')
  search.placeholder = '搜索项目'
  search.setAttribute('aria-label', search.placeholder)
  search.addEventListener('input', () => onIntent({ kind: 'search', query: search.value }))
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) event.stopPropagation()
  })
  const header = el('label', 'project-picker-search', icon('search'), search)
  const list = el('div', 'project-picker-list')
  const add = button('project-picker-row', '新建项目', '新建项目', () => onIntent({ kind: 'add' }), { icon: 'plus' })
  const popover = createPickerPopover(container, {
    className: 'project-picker',
    label: PROJECT_PICKER_LABEL,
    onKey: chord => (chord.key === 'Escape' || document.activeElement === search) && onKey(chord),
  })

  let drawn: string | undefined
  let open = false
  return {
    focusPanel() {
      search.focus()
    },
    render(view) {
      const signature = projectPickerSignature(view)
      if (signature === drawn) return
      drawn = signature
      popover.setOpen(view.open)
      if (!view.open) {
        open = false
        return
      }
      if (!open) {
        open = true
        const clear = button('project-picker-row', PROJECT_PICKER_CLEAR, PROJECT_PICKER_CLEAR,
          () => onIntent(view.global ? { kind: 'close' } : { kind: 'clear' }), { icon: 'close' })
        clear.setAttribute('aria-current', String(view.global))
        if (view.global) clear.appendChild(icon('check'))
        popover.setBody([header, list, el('div', 'project-picker-actions', add, clear)])
      }
      if (search.value !== view.query) search.value = view.query
      const rows = view.rows.map(row => {
        const node = button('project-picker-row', row.name, row.root,
          () => onIntent(row.current ? { kind: 'close' } : { kind: 'pick', root: row.root }), { icon: 'folder' })
        node.classList.toggle('selected', row.selected)
        node.classList.toggle('current', row.current)
        node.setAttribute('aria-current', String(row.current))
        if (row.current) node.appendChild(icon('check'))
        return node
      })
      if (!rows.length) {
        replace(list, el('div', 'project-picker-empty', view.query.trim() ? '没有匹配的项目' : '暂无项目'))
      } else {
        replace(list, ...rows)
        const selected = view.rows.findIndex(row => row.selected)
        if (selected >= 0) rows[selected]!.scrollIntoView({ block: 'nearest' })
        else list.scrollTop = 0
      }
    },
  }
}
