import { execFile } from 'node:child_process'
import { copyFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import type { WorkspaceAction } from '../runtime/protocol/workspaceFiles.js'
import type { LocalEditors } from './localEditors.js'
import { githubFileUrl } from './githubFile.js'
import { WorkspaceApplicationService } from './workspaceApplications.js'

const run = promisify(execFile)

async function openTerminal(cwd: string): Promise<void> {
  if (process.platform === 'darwin') await run('/usr/bin/open', ['-a', 'Terminal', cwd])
  else if (process.platform === 'win32') await run('cmd.exe', ['/d', '/c', 'start', 'cmd.exe', '/d'], { cwd, windowsHide: true })
  else await run('x-terminal-emulator', [], { cwd })
}

export function workspaceActions(window: BrowserWindow, editors: LocalEditors) {
  return async (file: string, action: Exclude<WorkspaceAction, 'path'>): Promise<boolean> => {
    switch (action) {
      case 'editor': await editors.open(dirname(file), { path: file }); break
      case 'terminal': await openTerminal(dirname(file)); break
      case 'reveal': shell.showItemInFolder(file); break
      case 'can-github': return !!await githubFileUrl(file)
      case 'github': {
        const url = await githubFileUrl(file)
        if (!url) throw new Error('当前文件没有可用的 GitHub 链接')
        await shell.openExternal(url)
        break
      }
      case 'save-as': {
        const result = await dialog.showSaveDialog(window, { title: '另存为', defaultPath: file })
        if (result.canceled || !result.filePath) return false
        if (result.filePath !== file) await copyFile(file, result.filePath)
        break
      }
    }
    return true
  }
}

export function workspaceApplications(window: BrowserWindow, editors: LocalEditors) {
  return new WorkspaceApplicationService({
    platform: process.platform,
    icon: async path => (await app.getFileIcon(path, { size: 'normal' })).toDataURL(),
    choose: async () => {
      const result = await dialog.showOpenDialog(window, {
        title: '选择打开方式', defaultPath: '/Applications', properties: ['openFile'],
        filters: [{ name: '应用程序', extensions: ['app'] }],
      })
      return result.canceled ? undefined : result.filePaths[0]
    },
    openDefault: async file => {
      const error = await shell.openPath(file)
      if (error) throw new Error('无法使用系统默认应用打开文件：' + error)
    },
    openEditor: file => editors.open(dirname(file), { path: file }),
  })
}
