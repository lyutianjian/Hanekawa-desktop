import type { SessionClient } from '../../../runtime/protocol/client.js'
import type { FileChoice, FileMenu } from '../../fileMenu.js'
import type { FileEditorBuffer } from './fileEditor.js'
import { fileMenu, preference, primaryApplication, setPreference } from './fileActions.js'
import { fileRoute, type FileReference } from './fileReference.js'

export interface FileDestination extends FileReference {
  preview: boolean
  expectedText?: string
  textOffset?: number
  current(): boolean
}

type NavigationClient = Pick<SessionClient, 'getSession' | 'resolveWorkspaceTarget' | 'listWorkspaceApplications' | 'openWorkspaceWith' | 'openWorkspaceFile' | 'readWorkspaceFile'>

export interface FileSource {
  sessionId: string
  client: NavigationClient
}

interface FileNavigationActions {
  show(destination: FileDestination): Promise<void>
  buffer(path: string): FileEditorBuffer | undefined
  menu?(input: FileMenu): Promise<FileChoice | undefined>
  copy?(text: string): Promise<boolean>
  changed?(): void
  confirmReveal(path: string): boolean
}

export type FileIntent = 'open' | 'menu' | 'external' | { kind: 'quote'; expectedText: string; textOffset?: number }

/** A second click or a lane change (including A → B → A) supersedes the
 * entire request, including a pending module import or document read. */
export class FileNavigation {
  private generation = 0

  cancel(): void { this.generation++ }

  async open(source: FileSource, reference: FileReference, actions: FileNavigationActions,
    intent: FileIntent = 'open', tabCurrent = () => true): Promise<void> {
    const request = ++this.generation
    const { client, sessionId } = source
    const current = () => request === this.generation && client.getSession()?.id === sessionId && tabCurrent()
    try {
      const target = await client.resolveWorkspaceTarget(sessionId, reference.path)
      if (!current()) return
      const { path } = target
      const route = fileRoute(target)
      const show = (preview: boolean) => actions.show({ ...reference, path, preview, current })
      const run = (action: 'path' | 'save-as' | 'editor' | 'reveal') => client.openWorkspaceFile(sessionId, path, action)
      const save = async () => {
        const buffer = actions.buffer(path)
        if (buffer) await buffer.saveForOpen()
        return current() && actions.buffer(path) === buffer
      }
      const launch = async (id: string, remember = false) => {
        if (!await save()) return
        const opened = id === 'editor' ? await run('editor') : await client.openWorkspaceWith(sessionId, path, id)
        if (opened === true && remember && current()) {
          setPreference(path, id)
          actions.changed?.()
        }
      }
      const copy = async (text: string) => {
        if (current() && !await actions.copy?.(text)) throw new Error('无法写入剪贴板')
      }

      // Returning to a selection is always internal. A changed extension or a
      // preferred external app must never turn a quote into a launch request.
      if (typeof intent === 'object' && intent.kind === 'quote') {
        if (route.kind === 'finder') throw new Error('引用来源已变为目录')
        return await actions.show({ ...reference, path, preview: reference.column === undefined, current, expectedText: intent.expectedText, textOffset: intent.textOffset })
      }
      if (route.kind === 'finder') {
        const choice = intent === 'menu'
          ? await actions.menu?.({ directory: true, text: false, preview: false, projectEditor: false, apps: [] })
          : { kind: 'reveal' }
        if (!current()) return
        if (choice?.kind === 'path') await copy(String(await run('path')))
        else if (choice?.kind === 'reveal') await run('reveal')
        return
      }
      const builtIn = route.kind === 'editor' || route.kind === 'preview'
      if (intent === 'open' && builtIn && !preference(path)) return await show(route.kind === 'preview')
      if (route.kind === 'choose' && !actions.menu) {
        if (actions.confirmReveal(path)) await run('reveal')
        return
      }

      const list = await client.listWorkspaceApplications(sessionId, path)
      if (!current()) return
      if (intent !== 'menu' && route.kind !== 'choose') {
        const explicit = preference(path)
        if (explicit && list.apps.some(app => app.id === explicit)) return await launch(explicit)
        if (intent === 'open' && builtIn) return await show(route.kind === 'preview')
        const id = primaryApplication(path, list, route.kind === 'editor' ? { name: '项目编辑器' } : undefined)?.id
          ?? list.recommendedId
        if (id) return await launch(id)
      }

      // Inspect bounded workspace text only when the menu needs it. Media
      // previews can be large, so don't transfer their bytes to paint a menu.
      const mayBeText = route.kind === 'editor' || route.kind === 'choose' || /\.(?:md|markdown|html?|csv)$/i.test(path)
      const file = mayBeText && !actions.buffer(path) ? await client.readWorkspaceFile(sessionId, path) : undefined
      if (!current()) return
      const text = actions.buffer(path)?.content ?? (file?.kind === 'text' ? file.content : undefined)
      const menu = fileMenu(path, list, text !== undefined, route.kind === 'preview' || /\.pdf$/i.test(path))
      const choice = await actions.menu?.(menu)
      if (!current() || !choice) return
      switch (choice.kind) {
        case 'source': if (menu.text) await show(false); break
        case 'preview': if (menu.preview) await show(true); break
        case 'path': await copy(String(await run('path'))); break
        case 'copy': if (text !== undefined) await copy(actions.buffer(path)?.content ?? text); break
        case 'reveal': await run('reveal'); break
        case 'save-as': if (await save()) await run('save-as'); break
        case 'reset': setPreference(path); actions.changed?.(); break
        case 'once':
        case 'always':
          if (choice.id === 'editor' ? menu.projectEditor : list.apps.some(app => app.id === choice.id)) {
            await launch(choice.id, choice.kind === 'always')
          }
      }
    } catch (error) {
      if (current()) throw error
    }
  }
}
