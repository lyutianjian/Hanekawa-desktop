export const PROJECT_PICKER_LABEL = '更改此聊天的项目'
export const PROJECT_PICKER_CLEAR = '不在项目中工作'

export interface ProjectPickerEntry {
  readonly root: string
  readonly name: string
}

export interface ProjectPickerState {
  readonly open: boolean
  readonly projects: readonly ProjectPickerEntry[]
  /** The global workspace has no selected project. */
  readonly current: string | undefined
  readonly query: string
  readonly selectedIndex: number
}

export interface ProjectPickerRow extends ProjectPickerEntry {
  readonly current: boolean
  readonly selected: boolean
}

export interface ProjectPickerView {
  readonly open: boolean
  readonly query: string
  readonly global: boolean
  readonly rows: readonly ProjectPickerRow[]
}

export type ProjectPickerIntent =
  | { kind: 'open' }
  | { kind: 'close' }
  | { kind: 'search'; query: string }
  | { kind: 'pick'; root: string }
  | { kind: 'add' }
  | { kind: 'clear' }
  | { kind: 'move'; direction: 'up' | 'down' }
  | { kind: 'none' }

export function createProjectPickerState(overrides: Partial<ProjectPickerState> = {}): ProjectPickerState {
  return { open: false, projects: [], current: undefined, query: '', selectedIndex: -1, ...overrides }
}

export function projectPickerView(state: ProjectPickerState): ProjectPickerView {
  const query = state.query.trim().toLowerCase()
  const projects = query ? state.projects.filter(project => project.name.toLowerCase().includes(query)) : state.projects
  const selectedIndex = Math.min(state.selectedIndex, projects.length - 1)
  const rows = projects.map((project, index) => ({
    ...project,
    current: project.root === state.current,
    selected: index === selectedIndex,
  }))
  return { open: state.open, query: state.query, global: state.current === undefined, rows }
}

export function moveProjectSelection(view: ProjectPickerView, direction: 'up' | 'down'): number {
  if (view.rows.length === 0) return -1
  const current = view.rows.findIndex(row => row.selected)
  if (current === -1) return direction === 'down' ? 0 : view.rows.length - 1
  const next = current + (direction === 'down' ? 1 : -1)
  return Math.max(0, Math.min(next, view.rows.length - 1))
}

export interface ProjectPickerChord {
  readonly key: string
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
}

export function projectPickerKeyToIntent(chord: ProjectPickerChord, view: ProjectPickerView): ProjectPickerIntent {
  if (!view.open || chord.ctrlKey || chord.metaKey) return { kind: 'none' }
  if (chord.key === 'Escape') return { kind: 'close' }
  if (chord.key === 'ArrowUp') return { kind: 'move', direction: 'up' }
  if (chord.key === 'ArrowDown') return { kind: 'move', direction: 'down' }
  if (chord.key === 'Enter') {
    const row = view.rows.find(one => one.selected)
    if (!row) return { kind: 'none' }
    return row.current ? { kind: 'close' } : { kind: 'pick', root: row.root }
  }
  return { kind: 'none' }
}

export function projectPickerSignature(view: ProjectPickerView): string {
  return JSON.stringify(view)
}
