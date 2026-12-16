import { copyText } from './clipboard.js'
import { FileNavigation, type FileIntent, type FileSource } from '../model/fileNavigation.js'
import type { FileReference } from '../model/fileReference.js'
import { approveFileClose } from '../model/fileEditor.js'
import type { FileWorkspace, FileWorkspaceBinding } from './fileWorkspaceView.js'

export class FileExplorerPanel {
  private readonly navigation = new FileNavigation()
  private source?: FileSource
  private readonly workspaces = new Map<string, FileWorkspace>()
  private active: FileWorkspace | undefined
  private requested: FileWorkspaceBinding | undefined
  private factory: typeof FileWorkspace | undefined
  private loading: Promise<void> | undefined
  private disposed = false
  constructor(private readonly container: HTMLElement, private readonly report: (error: unknown) => void) {}

  // Keep the source even when the files panel is closed: an external
  // delivery should not load CodeMirror or disturb the visible panel.
  setSource(source: FileSource | undefined): void {
    if (this.source?.sessionId !== source?.sessionId || this.source?.client !== source?.client) this.navigation.cancel()
    this.source = source
  }

  open(source: FileSource, reference: FileReference, showFiles: () => void, intent: FileIntent = 'open', current?: () => boolean): void {
    const { sessionId, client } = source
    if (this.disposed || this.source?.sessionId !== sessionId || this.source.client !== client) return
    void this.navigation.open(source, reference, {
      show: async destination => {
        showFiles()
        await this.loading
        if (destination.current() && this.active?.binding.sessionId === sessionId && this.active.binding.client === client) {
          await this.active.open(destination)
        }
      },
      buffer: path => this.workspaces.get(sessionId)?.tabs.get(path)?.editor?.buffer,
      menu: window.hanekawa?.fileMenu,
      copy: copyText,
      changed: () => this.updateEditors(),
      confirmReveal: path => window.confirm(path + ' 不会自动打开。要在所在文件夹中显示吗？'),
    }, intent, current).catch(this.report)
  }

  render(binding: FileWorkspaceBinding | undefined): void {
    if (this.requested && !binding) this.navigation.cancel()
    this.requested = binding
    if (this.disposed) return
    if (binding && !this.factory) {
      this.loading ??= import('./fileWorkspaceView.js').then(({ FileWorkspace }) => {
        this.factory = FileWorkspace
        this.render(this.requested)
      }).catch(this.report).finally(() => { this.loading = undefined })
      return
    }
    let workspace = binding ? this.workspaces.get(binding.sessionId) : undefined
    if (binding && !workspace) {
      const Workspace = this.factory!
      workspace = new Workspace(binding, this.report, (path, intent, current) => {
        this.open(binding, { path }, () => {}, intent, current)
      })
      this.workspaces.set(binding.sessionId, workspace)
    }
    if (workspace === this.active) return
    this.active?.setVisible(false)
    if (this.active) this.active.element.hidden = true
    this.active = workspace
    if (workspace) {
      if (workspace.element.parentNode !== this.container) this.container.append(workspace.element)
      workspace.element.hidden = false
      workspace.setVisible(true)
    }
  }
  retain(sessionIds: ReadonlySet<string>): void { for (const id of this.workspaces.keys()) if (!sessionIds.has(id)) this.release(id) }
  updateEditors(): void { this.active?.updateEditors() }
  find(): boolean { return this.active?.find() ?? false }
  refresh(): void { void this.active?.refresh() }
  hasPending(sessionId: string): boolean { return this.workspaces.get(sessionId)?.hasPending() ?? false }
  async guard(action: string, includes: (sessionId: string) => boolean = () => true): Promise<boolean> {
    const targets = () => [...this.workspaces].flatMap(([id, workspace]) => includes(id) ? workspace.closeTargets() : [])
    try {
      return await approveFileClose(targets, action, (message) => window.confirm(message))
    } catch (error) {
      this.report(error)
      return false
    }
  }
  release(sessionId: string): void {
    if (this.source?.sessionId === sessionId) this.setSource(undefined)
    if (this.requested?.sessionId === sessionId) this.requested = undefined
    const workspace = this.workspaces.get(sessionId)
    if (workspace === this.active) this.active = undefined
    workspace?.dispose()
    this.workspaces.delete(sessionId)
  }
  dispose(): void { this.navigation.cancel(); this.disposed = true; for (const workspace of this.workspaces.values()) workspace.dispose(); this.workspaces.clear() }
}
