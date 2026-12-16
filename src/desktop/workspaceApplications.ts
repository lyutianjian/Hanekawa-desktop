import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { WorkspaceApplications, WorkspaceApplication } from '../runtime/protocol/workspaceFiles.js'
import { fileRoute } from './fileRoute.js'

const run = promisify(execFile)
const bundleIds = {
  Safari: ['com.apple.Safari'],
  Numbers: ['com.apple.Numbers', 'com.apple.iWork.Numbers'],
  Pages: ['com.apple.Pages', 'com.apple.iWork.Pages'],
  Keynote: ['com.apple.Keynote', 'com.apple.iWork.Keynote'],
  Preview: ['com.apple.Preview'],
}

// Query Launch Services for this file, not a static list of app names. The
// script is constant; even quotes and newlines in filenames are just argv.
const handlersScript = `
ObjC.import('AppKit')
function run(args) {
  const ws = $.NSWorkspace.sharedWorkspace
  const file = $.NSURL.fileURLWithPath(args[0])
  const preferred = ObjC.unwrap(ws.URLForApplicationToOpenURL(file).path)
  return JSON.stringify(ObjC.unwrap(ws.URLsForApplicationsToOpenURL(file)).map(url => {
    const path = ObjC.unwrap(url.path)
    return {
      path, systemDefault: path === preferred,
      bundle: ObjC.unwrap($.NSBundle.bundleWithURL(url).bundleIdentifier),
      name: ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(url.path))
    }
  }))
}`

interface MacHandler {
  bundle: string
  name: string
  path: string
  systemDefault: boolean
}

export async function macHandlers(file: string): Promise<MacHandler[]> {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', handlersScript, file], {
    timeout: 4000, maxBuffer: 512 * 1024,
  })
  const handlers: MacHandler[] = JSON.parse(stdout)
  // Launch Services also registers development builds in project directories
  // and browser test caches. Don't recommend/launch these from a chat link.
  const roots = [
    '/Applications/', '/System/Applications/', '/System/Volumes/Preboot/Cryptexes/App/System/Applications/',
    join(homedir(), 'Applications') + '/',
  ]
  return handlers.filter(item => typeof item.bundle === 'string' && /^[a-zA-Z0-9._-]{1,256}$/.test(item.bundle)
    && typeof item.name === 'string' && item.name && typeof item.path === 'string' && item.path.endsWith('.app')
    && (item.systemDefault || roots.some(root => item.path.startsWith(root))))
}

async function checkMacApplication(app: string): Promise<void> {
  if (!isAbsolute(app) || !/\.app$/i.test(app) || !await stat(app).then(info => info.isDirectory(), () => false)) {
    throw new Error('所选应用不可用，请重新选择')
  }
}

async function openMacApplication(app: string, file: string): Promise<void> {
  await run('/usr/bin/open', ['-a', app, file], { timeout: 10000 })
}

interface Dependencies {
  platform: NodeJS.Platform
  icon(path: string): Promise<string>
  choose(): Promise<string | undefined>
  openDefault(file: string): Promise<void>
  openEditor(file: string): Promise<void>
  handlers?: typeof macHandlers
  checkApp?: typeof checkMacApplication
  launch?: typeof openMacApplication
}

export class WorkspaceApplicationService {
  private readonly icons = new Map<string, Promise<string | undefined>>()

  constructor(private readonly deps: Dependencies) {}

  private async installed(file: string): Promise<Map<string, MacHandler>> {
    const byId = new Map<string, MacHandler>()
    if (this.deps.platform === 'darwin') {
      const handlers = await (this.deps.handlers ?? macHandlers)(file).catch(() => [])
      for (const item of handlers) {
        const id = 'mac:' + item.bundle
        if (!byId.has(id) || item.systemDefault) byId.set(id, item)
      }
    }
    return byId
  }

  private icon(path: string): Promise<string | undefined> {
    const existing = this.icons.get(path)
    if (existing) return existing
    const pending = this.deps.icon(path).catch(() => {
      this.icons.delete(path)
      return undefined
    })
    this.icons.set(path, pending)
    return pending
  }

  async list(file: string): Promise<WorkspaceApplications> {
    const installed = await this.installed(file)
    const apps: WorkspaceApplication[] = await Promise.all([...installed].map(async ([id, item]) => ({
      id, name: item.name.replace(/\.app$/i, ''), icon: await this.icon(item.path), systemDefault: item.systemDefault,
    })))
    const route = fileRoute({ kind: 'file', path: file })
    if (route.kind !== 'choose') apps.push({ id: 'system', name: '系统默认应用' })
    if (this.deps.platform === 'darwin') apps.push({ id: 'other', name: '其他应用…' })
    else if (route.kind === 'editor') apps.push({ id: 'editor', name: '项目编辑器' })
    if (route.kind !== 'external') return { apps }
    const recommendedId = bundleIds[route.preferred].map(id => 'mac:' + id).find(id => installed.has(id)) ?? 'system'
    return { apps, recommendedId }
  }

  async open(file: string, appId: string, revalidate: () => Promise<void>): Promise<boolean> {
    if (appId === 'system') {
      if (fileRoute({ kind: 'file', path: file }).kind === 'choose') throw new Error('请选择具体应用打开此文件')
      await revalidate()
      await this.deps.openDefault(file)
      return true
    }
    if (appId === 'editor' && this.deps.platform !== 'darwin' && fileRoute({ kind: 'file', path: file }).kind === 'editor') {
      await revalidate()
      await this.deps.openEditor(file)
      return true
    }
    if (this.deps.platform !== 'darwin') throw new Error('当前平台不支持该应用')
    // Resolve a fresh OS entry at launch: no renderer path, no stale command,
    // and never silently substitute another app for a one-off choice.
    const chosen = appId === 'other'
    const handler = chosen ? undefined : (await this.installed(file)).get(appId)
    const app = chosen ? await this.deps.choose() : handler?.path
    if (!app && chosen) return false
    if (!app) throw new Error('应用已卸载或不再支持此文件，请重新选择')
    await (this.deps.checkApp ?? checkMacApplication)(app)
    await revalidate()
    try {
      await (this.deps.launch ?? openMacApplication)(app, file)
    } catch (cause) {
      throw new Error('无法使用' + (handler?.name ?? '所选应用') + '打开文件，请检查应用或重新选择', { cause })
    }
    return true
  }
}
