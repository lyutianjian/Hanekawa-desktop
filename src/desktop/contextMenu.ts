import { z } from 'zod/v3'
import type { FileChoice } from './fileMenu.js'
import type { MenuItemConstructorOptions } from 'electron'
import type { DesktopPlatform } from './types.js'

/**
 * The right-click menu, in Chinese, for the window's own document.
 *
 * Chromium shows nothing on right-click in an Electron window unless the app
 * builds a menu, so selecting a path in the transcript and right-clicking to
 * copy it did nothing at all. This is the menu every text field on both
 * platforms has: spelling suggestions when the word under the pointer is
 * misspelled, the four editing commands in an editable field, 复制 for a
 * selection, plus a link's address and an image.
 *
 * Built from the params Chromium hands `context-menu`, nothing else: enabled
 * states come from `editFlags`, so 粘贴 is grey with an empty clipboard and 剪切
 * is grey in a read-only field, exactly as the native field would draw them.
 * An empty template means "no menu", never an empty popup.
 *
 * Pure; `main.ts` pops it up and supplies the four actions that need a
 * `webContents` or the clipboard.
 */

/** The subset of Electron's `ContextMenuParams` this reads. */
export interface ContextMenuInput {
  readonly x: number
  readonly y: number
  readonly isEditable: boolean
  readonly selectionText: string
  readonly misspelledWord: string
  readonly dictionarySuggestions: readonly string[]
  readonly linkURL: string
  readonly mediaType: string
  readonly hasImageContents: boolean
  readonly editFlags: {
    readonly canCut: boolean
    readonly canCopy: boolean
    readonly canPaste: boolean
    readonly canSelectAll: boolean
  }
}

export interface ContextMenuActions {
  replaceMisspelling(word: string): void
  addToDictionary(word: string): void
  copyText(text: string): Promise<void>
  onCopyError(error: unknown): void
  copyImageAt(x: number, y: number): void
}

/** At most this many suggestions, the length macOS and Windows both show. */
const MAX_SUGGESTIONS = 5

export function contextMenuTemplate(
  params: ContextMenuInput,
  platform: DesktopPlatform,
  actions: ContextMenuActions,
): MenuItemConstructorOptions[] {
  // The platform's own word for it: macOS says 拷贝, Windows and Linux 复制.
  const copyLabel = platform === 'darwin' ? '拷贝' : '复制'
  const groups: MenuItemConstructorOptions[][] = []

  if (params.isEditable && params.misspelledWord !== '') {
    const word = params.misspelledWord
    const suggestions = params.dictionarySuggestions.slice(0, MAX_SUGGESTIONS)
    groups.push([
      ...(suggestions.length > 0
        ? suggestions.map((suggestion): MenuItemConstructorOptions => ({
            label: suggestion,
            click: () => actions.replaceMisspelling(suggestion),
          }))
        : [{ label: '没有拼写建议', enabled: false }]),
      { label: '添加到词典', click: () => actions.addToDictionary(word) },
    ])
  }

  if (params.isEditable) {
    groups.push(
      [
        { role: 'cut', label: '剪切', enabled: params.editFlags.canCut },
        { role: 'copy', label: copyLabel, enabled: params.editFlags.canCopy },
        { role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste },
      ],
      [{ role: 'selectAll', label: '全选', enabled: params.editFlags.canSelectAll }],
    )
  } else if (params.selectionText.trim() !== '') {
    groups.push([{ role: 'copy', label: copyLabel }])
  }

  if (params.linkURL !== '') {
    const url = params.linkURL
    groups.push([{ label: '复制链接地址', click: async () => {
      try {
        await actions.copyText(url)
      } catch (error) {
        actions.onCopyError(error)
      }
    } }])
  }

  if (params.mediaType === 'image' && params.hasImageContents) {
    groups.push([{ label: '复制图片', click: () => actions.copyImageAt(params.x, params.y) }])
  }

  return groups.flatMap((group, index) =>
    index === 0 ? group : [{ type: 'separator' } as MenuItemConstructorOptions, ...group],
  )
}

/** Only return an intent to the owning renderer. Save/launch still go
 * through the original session's validated workspace commands. */
export function fileMenuTemplate(input: unknown, platform: string, select: (choice: FileChoice) => void): MenuItemConstructorOptions[] {
  const menu = fileMenuInput.parse(input)
  const rows: MenuItemConstructorOptions[] = []
  const row = (label: string, choice: FileChoice): MenuItemConstructorOptions => ({ label, click: () => select(choice) })
  if (!menu.directory) {
    if (menu.preview) rows.push(row('在右侧预览', { kind: 'preview' }))
    if (menu.text) rows.push(row(menu.preview ? '查看源码' : '在右侧编辑', { kind: 'source' }))
    const apps = menu.apps.filter(item => item.id !== 'editor')
    if (menu.projectEditor) apps.unshift({ id: 'editor', name: '项目编辑器' })
    const primary = apps.find(item => item.id === menu.primary)
    if (primary) rows.push(row('使用' + primary.name + '打开', { kind: 'once', id: primary.id }))
    if (apps.length) {
      rows.push({ label: '打开方式', submenu: apps.map(app => row(app.name, { kind: 'once', id: app.id })) })
      const persistent = apps.filter(app => app.id !== 'other' && app.id !== 'editor')
      if (menu.extension && persistent.length) {
        rows.push({ label: '始终使用（' + menu.extension + '）', submenu: persistent.map(app => ({
          ...row(app.name, { kind: 'always', id: app.id }), type: 'checkbox', checked: menu.preference === app.id,
        })) })
      }
    }
    if (menu.preference) rows.push(row('恢复默认', { kind: 'reset' }))
    if (rows.length) rows.push({ type: 'separator' })
    rows.push(row('另存为…', { kind: 'save-as' }))
  }
  rows.push(row('复制文件路径', { kind: 'path' }))
  if (!menu.directory && menu.text) rows.push(row('复制文件内容', { kind: 'copy' }))
  rows.push(row(platform === 'darwin' ? '在 Finder 中显示' : '打开所在文件夹', { kind: 'reveal' }))
  return rows
}

const fileMenuInput = z.object({
  directory: z.boolean(), text: z.boolean(), preview: z.boolean(), projectEditor: z.boolean(),
  apps: z.array(z.object({ id: z.string().max(300), name: z.string().max(512) })).max(512),
  primary: z.string().max(300).optional(),
  extension: z.string().regex(/^\.[a-z0-9_+-]{1,64}$/).optional(),
  preference: z.string().max(300).optional(),
})
