import type { WorkspaceApplication, WorkspaceApplications } from '../../../runtime/protocol/workspaceFiles.js'
import type { FileMenu } from '../../fileMenu.js'
import { fileRoute } from './fileReference.js'

const key = 'hanekawa.openWith.v1'
const known = (path: string) => fileRoute({ path, kind: 'file' }).kind
function extension(path: string): string | undefined {
  if (known(path) === 'choose') return undefined
  return /.+(\.[a-z0-9_+-]{1,64})$/.exec(path.split('/').at(-1)!.toLowerCase())?.[1]
}

export function preference(path: string): string | undefined {
  const ext = extension(path)
  if (!ext) return
  try {
    const id = localStorage.getItem(key + ext)
    if (id === 'system' || (id && /^mac:[A-Za-z0-9._-]{1,256}$/.test(id))) return id
  } catch { /* Storage may be unavailable. Keep normal routing usable. */ }
}

export function setPreference(path: string, id?: string): void {
  const ext = extension(path)
  if (!ext) return
  if (id === undefined) localStorage.removeItem(key + ext)
  else if (id === 'system' || /^mac:[A-Za-z0-9._-]{1,256}$/.test(id)) localStorage.setItem(key + ext, id)
}

/** Project editor is a separate one-off action; never change its setting. */
export function primaryApplication(path: string, list: WorkspaceApplications, editor?: { name: string; icon?: string }): WorkspaceApplication | undefined {
  const route = known(path)
  if (route === 'choose') return
  const id = preference(path)
  const preferred = list.apps.find(app => app.id === id)
  const app = preferred ?? (route === 'editor' && editor ? { ...editor, id: 'editor' } : undefined)
    ?? list.apps.find(app => app.id === list.recommendedId)
    ?? list.apps.find(app => app.id === 'system')
  const handler = app?.id === 'system' && list.apps.find(item => item.systemDefault)
  return handler ? { ...handler, id: 'system' } : app
}

export function fileMenu(path: string, list: WorkspaceApplications, text: boolean, preview: boolean): FileMenu {
  const projectEditor = known(path) === 'editor'
  return {
    directory: false, text, preview, projectEditor,
    apps: list.apps.map(({ id, name }) => ({ id, name })),
    primary: primaryApplication(path, list, projectEditor ? { name: '项目编辑器' } : undefined)?.id,
    extension: extension(path), preference: preference(path),
  }
}
