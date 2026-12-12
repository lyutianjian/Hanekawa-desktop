import type { WireComputerBinding } from '../../shellProtocol.js'
import { COMPUTER_STATE_LABELS, computerBindingState, computerBindingTitle } from '../../computer/bindingPresentation.js'
import { button } from './controls.js'
import { dismissable } from './dismiss.js'
import { el, replace } from './dom.js'

interface ComputerPopoverActions {
  preview(id: string, enabled: boolean): void
  jump(lane: string): void
  release(ids: readonly string[]): void
  onOpenChanged(open: boolean): void
}

export function createComputerPopoverView(actions: ComputerPopoverActions) {
  const trigger = button('titlebar-rail titlebar-side-button', '', '桌面控制', () => setOpen(panel.hidden === true, true), { icon: 'mouse-pointer' })
  const dot = el('span', 'titlebar-side-dot')
  dot.setAttribute('aria-hidden', 'true')
  trigger.appendChild(dot)
  trigger.setAttribute('aria-haspopup', 'dialog')
  trigger.setAttribute('aria-expanded', 'false')
  const panel = el('div', 'titlebar-menu computer-popover')
  panel.id = 'computer-popover'
  panel.hidden = true
  panel.tabIndex = -1
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '桌面控制')
  trigger.setAttribute('aria-controls', panel.id)
  const host = el('div', 'computer-popover-shell', trigger, panel)
  host.hidden = true
  let signature: string | undefined

  function setOpen(open: boolean, returnFocus = false): void {
    if (open === !panel.hidden) return
    panel.hidden = !open
    trigger.classList.toggle('open', open)
    trigger.setAttribute('aria-expanded', String(open))
    actions.onOpenChanged(open)
    if (open) ([...panel.querySelectorAll('button')].find(button => !button.disabled) ?? panel).focus()
    else if (returnFocus && !host.hidden) trigger.focus()
  }

  dismissable([panel, trigger], {
    isOpen: () => !panel.hidden,
    close: () => setOpen(false, true),
  })
  host.addEventListener('focusout', event => {
    const next = event.relatedTarget
    if (next instanceof Node && !host.contains(next)) setOpen(false)
  })
  host.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || panel.hidden) return
    event.preventDefault()
    event.stopPropagation()
    setOpen(false, true)
  })

  return {
    host,
    render(bindings: readonly WireComputerBinding[], lane: string | undefined, pendingRelease: ReadonlySet<string>, pendingPreview: ReadonlySet<string>) {
      const rows = bindings.map(binding => ({
        binding,
        state: computerBindingState(binding),
        canJump: binding.lane !== lane,
        canRelease: !pendingRelease.has(binding.appId),
        canPreview: binding.previewAvailable && !pendingRelease.has(binding.appId) && !pendingPreview.has(binding.appId),
      }))
      const next = JSON.stringify(rows)
      if (next === signature) return
      signature = next
      host.hidden = rows.length === 0
      if (host.hidden) {
        setOpen(false)
        replace(panel)
        return
      }
      const state = rows.find(row => row.state === 'locked' || row.state === 'takenOver')?.state
        ?? (rows.some(row => row.state === 'executing') ? 'executing' : 'bound')
      trigger.dataset.state = state
      trigger.title = `桌面控制 · ${rows.length} 个应用`
      trigger.setAttribute('aria-label', `${trigger.title} · ${COMPUTER_STATE_LABELS[state]}`)
      const previousFocus = panel.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined
      let focus: HTMLElement | undefined
      const rowButton = (key: string, label: string, title: string, run: () => void, enabled = true) => {
        const node = button('computer-popover-action', label, title, run, { enabled })
        node.dataset.action = key
        if (enabled && previousFocus?.dataset.action === key) focus = node
        return node
      }
      const ids = rows.flatMap(row => row.canRelease ? [row.binding.appId] : [])
      const heading = el('div', 'computer-popover-heading', '桌面控制',
        el('span', 'computer-popover-count', `${rows.length} 个应用`))
      const items = rows.map(({ binding, state, canJump, canRelease, canPreview }) => {
        const { appId, appName, previewOpen } = binding
        const name = el('span', 'computer-popover-name', appName)
        const dot = el('span', 'computer-dot')
        dot.setAttribute('aria-hidden', 'true')
        const status = el('span', 'computer-popover-status', dot, COMPUTER_STATE_LABELS[state])
        const target = el('span', 'computer-popover-target', name, status)
        target.title = computerBindingTitle(binding)
        const row = el('div', 'computer-popover-row', target,
          el('span', 'computer-actions',
            canJump && rowButton(`${appId}:jump`, '跳转', `跳转到 ${appName} 所属会话`, () => {
              setOpen(false, true)
              actions.jump(binding.lane)
            }),
            rowButton(`${appId}:preview`, previewOpen ? '关闭预览' : '预览', `${previewOpen ? '关闭预览' : '预览'} · ${appName}`,
              () => actions.preview(appId, !previewOpen), canPreview),
            rowButton(`${appId}:release`, '释放', `释放 ${appName} 的桌面控制`, () => actions.release([appId]), canRelease),
          ))
        row.setAttribute('role', 'group')
        row.setAttribute('aria-label', target.title)
        row.dataset.state = state
        return row
      })
      replace(panel, heading, ...items, rows.length > 1 && el('div', 'computer-popover-footer',
        rowButton('all', '释放全部控制', '释放全部桌面控制', () => actions.release(ids), ids.length > 0)))
      if (previousFocus && !panel.hidden) (focus ?? panel).focus()
    },
  }
}
