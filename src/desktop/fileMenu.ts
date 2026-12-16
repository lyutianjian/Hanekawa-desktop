/** UI-only IPC. Neither a path nor an executable command crosses this channel. */
export const FILE_MENU_CHANNEL = 'hanekawa:file-menu'

export interface FileMenu {
  directory: boolean
  text: boolean
  preview: boolean
  projectEditor: boolean
  apps: { id: string; name: string }[]
  primary?: string
  extension?: string
  preference?: string
}

export type FileChoice =
  | { kind: 'preview' | 'source' | 'path' | 'copy' | 'reveal' | 'save-as' | 'reset' }
  | { kind: 'once' | 'always'; id: string }
