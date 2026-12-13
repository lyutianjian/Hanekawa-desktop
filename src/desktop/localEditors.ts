import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { WireEditor } from './shellProtocol.js'
import { openInEditor, type EditorTarget } from './openInEditor.js'

const run = promisify(execFile)

export async function macIconResource(bundle: string): Promise<string> {
  const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIconFile', 'raw', join(bundle, 'Contents/Info.plist')])
  const name = stdout.trim()
  return join(bundle, 'Contents/Resources', name.endsWith('.icns') ? name : name + '.icns')
}

const editors = [
  { name: 'VS Code', app: 'Visual Studio Code', cli: 'code', windows: 'Microsoft VS Code/Code.exe', goto: true },
  { name: 'Cursor', app: 'Cursor', cli: 'cursor', windows: 'cursor/Cursor.exe', goto: true },
  { name: 'Zed', app: 'Zed', cli: 'zed', windows: 'Zed/Zed.exe', goto: false },
  { name: 'Windsurf', app: 'Windsurf', cli: 'windsurf', windows: 'Windsurf/Windsurf.exe', goto: true },
  { name: 'Sublime Text', app: 'Sublime Text', cli: 'subl', windows: 'Sublime Text/sublime_text.exe', goto: false },
]

interface InstalledEditor {
  name: string
  command: string
  iconPath: string
  goto: boolean
}

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK)
    return (await stat(file)).isFile()
  } catch { return false }
}

export async function detectEditors(): Promise<InstalledEditor[]> {
  const paths = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const found = await Promise.all(editors.map(async ({ name, app, cli, windows, goto }) => {
    if (process.platform === 'darwin') {
      for (const base of ['/Applications', join(homedir(), 'Applications')]) {
        const iconPath = join(base, app + '.app')
        const bin = goto ? 'Resources/app/bin/' + cli : cli === 'zed' ? 'MacOS/cli' : 'SharedSupport/bin/subl'
        const command = join(iconPath, 'Contents', bin)
        if (await executable(command)) return { name, iconPath, command, goto }
      }
    }
    const candidates = process.platform === 'win32'
      ? [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]
        .flatMap(base => base ? [join(base, windows)] : []).concat(paths.map(base => join(base, cli + '.exe')))
      : paths.map(base => join(base, cli))
    for (const command of candidates) {
      if (await executable(command)) return { name, iconPath: command, command, goto }
    }
  }))
  return found.filter((item): item is InstalledEditor => !!item)
}

export class LocalEditors {
  private current?: InstalledEditor
  private preferred?: string
  private readonly icons = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly icon: (path: string) => Promise<string>,
    private readonly openDefault: (path: string) => Promise<void>,
    private readonly detect = detectEditors,
  ) {}

  async list(preferred?: string): Promise<WireEditor[]> {
    this.preferred = preferred
    const installed = await this.detect()
    const selected = installed.find(item => item.name === this.preferred) ?? installed[0]
    this.current = selected
    return Promise.all(installed.map(async item => {
      if (!this.icons.has(item.iconPath)) {
        this.icons.set(item.iconPath, this.icon(item.iconPath).catch(() => undefined))
      }
      return { name: item.name, icon: await this.icons.get(item.iconPath), selected: item === selected }
    }))
  }

  async open(cwd: string, target?: EditorTarget): Promise<void> {
    if (!this.current || !await executable(this.current.command)) await this.list(this.preferred)
    const editor = this.current
    if (!editor) return this.openDefault(target?.path ?? cwd)
    await openInEditor(cwd, target, { editor })
  }
}
