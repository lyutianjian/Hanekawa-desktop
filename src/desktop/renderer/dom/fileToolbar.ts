import type { WireEditor } from '../../shellProtocol.js'
import type { WorkspaceAction } from '../../../runtime/protocol/workspaceFiles.js'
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
  run(path: string, action: WorkspaceAction): Promise<boolean | string>
  refresh(): Promise<void>
  tree(visible: boolean): void
  report(error: unknown): void
}

function appIcon(editor?: WireEditor): Node {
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
    if (this.path) void this.open(this.path, this.editor, 'editor').catch(this.actions.report)
  })
  private visible = true
  private path?: string
  private editor?: FileEditorView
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
    const selected = this.actions.editors.options().find(item => item.selected)
    this.primary.title = `使用${selected?.name ?? '默认应用'}打开`
    this.primary.setAttribute('aria-label', this.primary.title)
    replace(this.primary, appIcon(selected), el('span', 'btn-label', '打开'))
  }

  dismiss(): void { this.closeMenu?.() }

  render(path?: string, editor?: FileEditorView): void {
    this.dismiss()
    this.path = path
    this.editor = editor
    const location = el('span', 'file-current-path')
    if (path) {
      location.title = path
      location.append(el('bdi', '', path.split('/').join(' / ')))
    }
    const more = this.trigger('更多操作', 'more', menu => {
      if (path) {
        this.row(menu, '复制文件路径', async () => copy(String(await this.actions.run(path, 'path'))), 'copy')
        this.row(menu, '复制相对路径', () => copy(path))
        this.row(menu, '复制文件名', () => copy(path.split('/').at(-1)!))
        if (editor) this.row(menu, '复制文件内容', () => copy(editor.buffer.content))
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
      this.element.append(toggle)
    }
    if (editor) this.element.append(button('file-button file-tool', '', '查找文件内容（⌘F / Ctrl+F）', () => editor.find(), { icon: 'file-search' }))
    if (path) {
      const dropdown = this.trigger('打开方式', 'chevron-down', menu => {
        const options = this.actions.editors.options()
        for (const option of options) {
          const item = this.row(menu, option.name, async () => {
            if (!option.selected) await this.actions.editors.select(option.name)
            await this.open(path, editor, 'editor')
          })
          item.prepend(appIcon(option))
          if (option.selected) item.append(icon('check'))
        }
        if (!options.length) this.row(menu, '默认应用', () => this.open(path, editor, 'editor'), 'file')
        this.row(menu, '终端', () => this.actions.run(path, 'terminal'), 'terminal')
        menu.append(el('hr'))
        this.row(menu, '打开所在文件夹', () => this.actions.run(path, 'reveal'), 'folder-open')
        const github = this.row(menu, '在 GitHub 中打开', () => this.actions.run(path, 'github'), 'external')
        github.hidden = true
        void this.actions.run(path, 'can-github').then(ok => { github.hidden = !ok }).catch(this.actions.report)
        this.row(menu, '另存为…', () => this.open(path, editor, 'save-as'), 'file')
      })
      this.element.append(el('div', 'file-open-group', this.primary, dropdown))
    }
    this.element.append(this.folder)
  }

  private async open(path: string, editor: FileEditorView | undefined, action: 'editor' | 'save-as'): Promise<void> {
    if (editor && !await editor.buffer.flush()) throw new Error('当前修改尚未保存，请先处理保存问题')
    await this.actions.run(path, action)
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
      this.element.append(menu)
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
