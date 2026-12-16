import type { WireEditor } from '../../shellProtocol.js'
import { primaryApplication } from '../model/fileActions.js'
import type { WorkspaceAction, WorkspaceApplications } from '../../../runtime/protocol/workspaceFiles.js'
import type { FileEditorView } from './fileEditorView.js'
import { copyText } from './clipboard.js'
import { button } from './controls.js'
import { dismissable } from './dismiss.js'
import { el, replace } from './dom.js'
import { followPointer, rovingFocus } from './focus.js'
import { icon, type IconName } from './icons.js'

export interface EditorPicker {
  options(): WireEditor[]
  select(name: string): Promise<void>
}

interface ToolbarActions {
  editors: EditorPicker
  applications(path: string): Promise<WorkspaceApplications>
  openFile(path: string, intent: 'external' | 'menu', current: () => boolean): void
  run(path: string, action: WorkspaceAction): Promise<boolean | string>
  refresh(): Promise<void>
  tree(visible: boolean): void
  report(error: unknown): void
}

function appIcon(editor?: { icon?: string }): Node {
  if (!editor?.icon) return icon('file-code')
  const image = el('img', 'editor-app-icon')
  image.alt = ''
  image.src = editor.icon
  return image
}

async function copy(value: string): Promise<void> {
  if (!await copyText(value)) throw new Error('无法写入剪贴板')
}

export class FileToolbar {
  readonly element = el('div', 'file-breadcrumb')
  private readonly folder = button('file-button file-tool', '', '隐藏文件', () => this.showTree(!this.visible), { icon: 'folder' })
  private readonly primary = button('file-button file-primary', '', '打开', () => {
    this.open('external')
  })
  private visible = true
  private path?: string
  private tab = 0
  private lookup = 0
  private closeMenu?: () => void

  constructor(private readonly actions: ToolbarActions) {
    this.showTree(true)
    this.updateEditors()
  }

  showTree(visible: boolean): void {
    this.visible = visible
    this.folder.title = visible ? '隐藏文件' : '显示文件'
    this.folder.setAttribute('aria-label', this.folder.title)
    this.folder.setAttribute('aria-pressed', String(visible))
    this.actions.tree(visible)
  }

  updateEditors(): void {
    const request = ++this.lookup
    const path = this.path
    if (!path) return
    const paint = (app?: { name: string; icon?: string }) => {
      this.primary.title = app ? '使用' + app.name + '打开' : '选择打开方式'
      this.primary.setAttribute('aria-label', this.primary.title)
      replace(this.primary, appIcon(app), el('span', 'btn-label', '打开'))
    }
    paint()
    void this.actions.applications(path).then(list => {
      if (request !== this.lookup) return
      const editor = this.actions.editors.options().find(item => item.selected)
      paint(primaryApplication(path, list, editor))
    }).catch(error => { if (request === this.lookup) this.actions.report(error) })
  }

  suspend(): void { this.dismiss(); this.lookup++; this.tab++ }

  private open(intent: 'external' | 'menu'): void {
    const tab = this.tab
    if (this.path) this.actions.openFile(this.path, intent, () => tab === this.tab)
  }

  dismiss(): void { this.closeMenu?.() }

  render(path?: string, editor?: FileEditorView): void {
    this.suspend()
    this.path = path
    this.updateEditors()
    const location = el('span', 'file-current-path')
    if (path) {
      location.title = path
      location.appendChild(el('bdi', '', path.split('/').join(' / ')))
    }
    const more = this.trigger('更多操作', 'more', menu => {
      if (path) {
        this.row(menu, '复制相对路径', () => copy(path))
        this.row(menu, '复制文件名', () => copy(path.split('/').at(-1)!))
        const editors = this.actions.editors.options()
        if (editors.length > 1) {
          menu.append(el('hr'))
          for (const option of editors) {
            const item = this.row(menu, '项目编辑器：' + option.name, () => this.actions.editors.select(option.name))
            item.prepend(appIcon(option))
            if (option.selected) item.append(icon('check'))
          }
          menu.append(el('hr'))
        }
        this.row(menu, '终端', () => this.actions.run(path, 'terminal'), 'terminal')
        const github = this.row(menu, '在 GitHub 中打开', () => this.actions.run(path, 'github'), 'external')
        github.hidden = true
        void this.actions.run(path, 'can-github').then(ok => { github.hidden = !ok }).catch(this.actions.report)
        menu.append(el('hr'))
      }
      this.row(menu, '刷新', this.actions.refresh, 'rotate-cw')
    })
    replace(this.element, location, more)
    if (editor?.markdown) {
      const toggle = button('file-button file-tool', '', '', () => { editor.togglePreview(); sync() }, { icon: 'eye' })
      const sync = () => {
        toggle.title = editor.rendered ? '显示 Markdown 源码' : '渲染 Markdown'
        toggle.setAttribute('aria-label', toggle.title)
        toggle.setAttribute('aria-pressed', String(editor.rendered))
      }
      sync()
      this.element.appendChild(toggle)
    }
    if (editor) this.element.appendChild(button('file-button file-tool', '', '查找文件内容（⌘F / Ctrl+F）', () => editor.find(), { icon: 'file-search' }))
    if (path) {
      const dropdown = button('file-button file-tool', '', '打开方式', () => this.open('menu'), { icon: 'chevron-down' })
      dropdown.setAttribute('aria-haspopup', 'menu')
      this.element.appendChild(el('div', 'file-open-group', this.primary, dropdown))
    }
    this.element.appendChild(this.folder)
  }

  private row(menu: HTMLElement, label: string, run: () => Promise<unknown>, glyph?: IconName): HTMLButtonElement {
    const item = button('file-button file-menu-item', label, label, () => {
      this.dismiss()
      void run().catch(this.actions.report)
    }, { icon: glyph })
    menu.append(item)
    return item
  }

  private trigger(label: string, glyph: IconName, populate: (menu: HTMLElement) => void): HTMLButtonElement {
    const trigger = button('file-button file-tool', '', label, () => {
      if (trigger.getAttribute('aria-expanded') === 'true') { this.dismiss(); return }
      this.dismiss()
      const menu = el('div', 'file-action-menu')
      populate(menu)
      trigger.setAttribute('aria-expanded', 'true')
      this.element.appendChild(menu)
      const close = () => {
        unregister()
        this.closeMenu = undefined
        trigger.setAttribute('aria-expanded', 'false')
        menu.remove()
      }
      const unregister = dismissable([trigger, menu], { isOpen: () => menu.isConnected, close })
      this.closeMenu = close
      const items = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not([hidden])')]
      followPointer(menu, '.file-menu-item')
      menu.addEventListener('focusout', event => {
        if (event.relatedTarget instanceof Node && !menu.contains(event.relatedTarget) && event.relatedTarget !== trigger) close()
      })
      menu.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
          trigger.focus()
        } else rovingFocus(event, items(), true, () => {})
      })
      items()[0]?.focus()
    }, { icon: glyph })
    trigger.setAttribute('aria-expanded', 'false')
    return trigger
  }
}
