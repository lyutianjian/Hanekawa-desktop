export interface WorkspaceEntry {
  path: string
  name: string
  kind: 'directory' | 'file' | 'link'
}

export interface WorkspaceTarget {
  /** Canonical slash-separated path from the source session's root ('.' for the root). */
  path: string
  kind: 'file' | 'directory'
}

export interface WorkspaceListing {
  entries: WorkspaceEntry[]
  nextOffset?: number
}

export type WorkspaceFile =
  | { kind: 'text'; path: string; size: number; revision: string; content: string }
  | { kind: 'image' | 'pdf'; path: string; size: number; revision: string; mime: string; bytes: Uint8Array }
  | { kind: 'unsupported'; path: string; size: number; reason: string }

export type WorkspaceSaveResult =
  | { kind: 'saved'; revision: string }
  | { kind: 'conflict'; disk: WorkspaceFile | null }

export interface WorkspaceSearchResult {
  entries: WorkspaceEntry[]
  truncated: boolean
  cancelled: boolean
}

export type PdfResourceKind = 'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl'

export const workspaceActions = ['editor', 'terminal', 'reveal', 'github', 'can-github', 'save-as', 'path'] as const
export type WorkspaceAction = typeof workspaceActions[number]

export interface WorkspaceApplication {
  id: string
  name: string
  icon?: string
  systemDefault?: boolean
}

export interface WorkspaceApplications {
  apps: WorkspaceApplication[]
  /** Absent when this format requires an explicit choice. */
  recommendedId?: string
}

export type WorkspaceFileCommand = { id: string; sessionId: string } & (
  | { type: 'workspace-list'; path: string; offset: number }
  | { type: 'workspace-search'; path: string; query: string }
  | { type: 'workspace-resolve'; path: string }
  | { type: 'workspace-read'; path: string }
  | { type: 'workspace-save'; path: string; content: string; expectedRevision: string }
  | { type: 'workspace-watch'; paths: string[] }
  | { type: 'workspace-apps'; path: string }
  | { type: 'workspace-open-with'; path: string; appId: string }
  | { type: 'workspace-open'; path: string; action: WorkspaceAction }
  | { type: 'workspace-pdf-resource'; kind: PdfResourceKind; name: string }
)

export interface WorkspaceFilesChanged {
  paths: string[]
  error?: string
}
