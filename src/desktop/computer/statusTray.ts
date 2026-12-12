import type { MenuItemConstructorOptions, NativeImage, Tray } from 'electron'
import { COMPUTER_STATE_LABELS, computerBindingState, computerBindingTitle } from './bindingPresentation.js'
import type { WireComputerBinding } from '../shellProtocol.js'

export interface ComputerStatusTrayPort {
  loadTemplateImage(path: string): NativeImage
  create(image: NativeImage): Tray
  setMenu(tray: Tray, template: MenuItemConstructorOptions[]): void
}

export interface ComputerStatusTrayActions {
  available(): boolean
  showWindow(): void
  activateLane(lane: string): void
  release(appId: string): Promise<void>
  setPreview(appId: string, enabled: boolean): Promise<void>
  releaseAll(appIds: string[]): Promise<void>
  error(error: unknown): void
}

export class ComputerStatusTray {
  private tray?: Tray

  constructor(
    private readonly path: string,
    private readonly port: ComputerStatusTrayPort,
    private readonly actions: ComputerStatusTrayActions,
  ) {}

  update(platform: string, bindings: readonly WireComputerBinding[]): void {
    if (platform !== 'darwin' || bindings.length === 0) {
      this.dispose()
      return
    }
    try {
      if (!this.tray) {
        const image = this.port.loadTemplateImage(this.path)
        if (image.isEmpty()) throw new Error('菜单栏图标为空或无法加载')
        image.setTemplateImage(true)
        this.tray = this.port.create(image)
      }
      const title = `桌面控制 · ${bindings.length} 个应用`
      this.tray.setToolTip(`Hanekawa · ${title}`)

      const run = (action: () => void | Promise<void>) => () => {
        if (this.actions.available()) void Promise.resolve().then(action).catch(error => this.actions.error(error))
      }
      const menu: MenuItemConstructorOptions[] = [{ label: title, enabled: false }]
      for (const binding of bindings) {
        const { lane, appId, appName, previewOpen, previewAvailable } = binding
        const status = COMPUTER_STATE_LABELS[computerBindingState(binding)]
        menu.push({
          label: `${menuAppName(appName)}  ·  ${status}`,
          accessibilityLabel: `${appName}，${status}`,
          toolTip: computerBindingTitle(binding),
          submenu: [
            { label: '打开会话', click: run(() => {
              this.actions.showWindow()
              this.actions.activateLane(lane)
            }) },
            { label: '窗口预览', type: 'checkbox', checked: previewOpen, enabled: previewAvailable,
              click: run(() => this.actions.setPreview(appId, !previewOpen)) },
            { type: 'separator' },
            { label: '释放控制', click: run(() => this.actions.release(appId)) },
          ],
        })
      }
      menu.push({ type: 'separator' })
      if (bindings.length > 1) {
        menu.push({ label: '释放全部控制', click: run(() => this.actions.releaseAll(bindings.map(binding => binding.appId))) })
      }
      menu.push({ label: '显示 Hanekawa', click: run(() => this.actions.showWindow()) })
      this.port.setMenu(this.tray, menu)
    } catch (error) {
      this.dispose()
      this.actions.error(error)
    }
  }

  dispose(): void {
    this.tray?.destroy()
    this.tray = undefined
  }
}

// Native menus size themselves to their longest label. Preserve distinguishing suffixes.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function menuAppName(name: string): string {
  const text = name.replace(/\s+/gu, ' ').trim()
  if (text.length <= 20) return text
  const parts = Array.from(graphemes.segment(text), part => part.segment)
  return parts.length <= 20 ? text : parts.slice(0, 14).join('').trimEnd() + '…' + parts.slice(-5).join('').trimStart()
}
