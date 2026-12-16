import type { WorkspaceFile, WorkspaceSaveResult } from '../../../runtime/protocol/workspaceFiles.js'

export type TextDocument = Extract<WorkspaceFile, { kind: 'text' }>
export type FileSaveState = 'clean' | 'dirty' | 'saving' | 'error' | 'conflict'
export const FILE_SAVE_LABELS: Record<FileSaveState, string> = { clean: '已保存', dirty: '有改动', saving: '正在保存…', error: '保存失败', conflict: '外部修改冲突' }

/** One buffer owns its save queue, even while a different session is visible. */
export class FileEditorBuffer {
  content: string
  base: TextDocument
  status: FileSaveState = 'clean'
  error = ''
  disk: WorkspaceFile | null | undefined
  composing = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<boolean> | undefined
  private disposed = false
  private refreshing = 0
  private edits = 0

  constructor(file: TextDocument, private readonly save: (content: string, revision: string) => Promise<WorkspaceSaveResult>, private readonly changed: () => void, private readonly delay = 700) {
    this.content = file.content
    this.base = file
  }

  get dirty(): boolean { return this.content !== this.base.content }

  get editVersion(): number { return this.edits }
  get needsReview(): boolean { return this.dirty || this.status === 'conflict' }

  edit(content: string): void {
    this.edits++
    this.content = content
    if (this.status !== 'conflict') this.status = this.saving ? 'saving' : this.dirty ? 'dirty' : 'clean'
    this.schedule()
    this.changed()
  }

  composition(active: boolean): void {
    this.composing = active
    if (active) clearTimeout(this.timer)
    else this.schedule()
  }

  private schedule(): void {
    clearTimeout(this.timer)
    if (this.disposed || this.composing || !this.dirty || this.status === 'conflict' || this.saving) return
    this.timer = setTimeout(() => { void this.flush() }, this.delay)
  }

  /** A clean-looking conflict (e.g. a deleted file) can pass flush() but
   * must never launch an external app against a different disk version. */
  async saveForOpen(): Promise<void> {
    if (!await this.flush() || this.disposed || this.needsReview || this.composing) {
      throw new Error(this.base.path + ' 尚未保存或存在冲突，请先在文件面板中处理')
    }
  }

  async flush(): Promise<boolean> {
    clearTimeout(this.timer)
    if (this.saving) return this.saving
    if (this.disposed || this.status === 'conflict' || this.composing) return !this.dirty
    this.saving = this.drain()
    try { return await this.saving } finally { this.saving = undefined }
  }

  private async drain(): Promise<boolean> {
    while (this.dirty && !this.disposed && !this.composing) {
      const content = this.content
      this.status = 'saving'
      this.changed()
      try {
        const result = await this.save(content, this.base.revision)
        if (this.disposed) return false
        if (result.kind === 'conflict') {
          this.disk = result.disk
          this.status = 'conflict'
          this.changed()
          return false
        }
        this.base = { ...this.base, content, revision: result.revision }
        this.error = ''
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error)
        this.status = 'error'
        this.changed()
        return false
      }
    }
    this.status = this.dirty ? 'dirty' : 'clean'
    this.changed()
    return !this.dirty
  }

  async refresh(read: () => Promise<WorkspaceFile>): Promise<void> {
    const generation = ++this.refreshing
    if (this.saving) await this.saving
    const base = this.base
    try {
      const disk = await read()
      if (this.disposed || generation !== this.refreshing || this.saving || base !== this.base) return
      if (disk.kind === 'text' && disk.revision === this.base.revision && this.status !== 'conflict') return
      if (!this.dirty && disk.kind === 'text') this.accept(disk)
      else { clearTimeout(this.timer); this.disk = disk; this.status = 'conflict'; this.changed() }
    } catch (error) {
      if (this.disposed || generation !== this.refreshing || this.saving || base !== this.base) return
      clearTimeout(this.timer)
      this.disk = null
      this.error = error instanceof Error ? error.message : String(error)
      this.status = 'conflict'
      this.changed()
    }
  }

  accept(file: TextDocument): void {
    this.edits++
    clearTimeout(this.timer)
    this.base = file
    this.content = file.content
    this.disk = undefined
    this.error = ''
    this.status = 'clean'
    this.changed()
  }

  async overwrite(): Promise<boolean> {
    if (this.disk?.kind !== 'text') return false
    this.base = this.disk
    this.disk = undefined
    this.status = 'dirty'
    return this.flush()
  }

  dispose(): void { this.disposed = true; this.refreshing++; clearTimeout(this.timer) }
}

export interface FileCloseTarget {
  readonly sessionId: string
  readonly label: string
  readonly buffer: FileEditorBuffer
}

/**
 * Preflight only. The host can time out or decline even after the user says
 * yes. Never call accept() here: actual workspace disposal, not this request,
 * is what releases a draft. Flush the same autosave queues as a single close.
 */
export async function approveFileClose(
  targets: () => readonly FileCloseTarget[],
  action: string,
  confirmDiscard: (message: string) => boolean,
): Promise<boolean> {
  await Promise.all(targets().map(({ buffer }) => buffer.flush()))
  const pending = () => targets().filter(({ buffer }) => buffer.needsReview)
  const review = pending().map(({ buffer, label, sessionId }) => ({
    buffer, label, sessionId, version: buffer.editVersion, base: buffer.base,
    disk: buffer.disk, status: buffer.status, composing: buffer.composing,
  }))
  if (!review.length) return true
  const lines = review.map(({ label, sessionId, base, status }) =>
    `• ${label}（会话 ${sessionId}） · ${base.path} · ${FILE_SAVE_LABELS[status]}`)
  if (!confirmDiscard([`${action}将放弃以下文件的未保存修改：`, ...lines, '', `放弃并${action}？`].join('\n'))) return false

  // A new draft, replacement editor, intervening edit (even edit → undo),
  // or changed disk conflict is not covered by this answer. Fail closed.
  const current = pending()
  return current.length === review.length && review.every((entry, index) => {
    const now = current[index]!
    const { buffer } = now
    return now.sessionId === entry.sessionId && buffer === entry.buffer && buffer.editVersion === entry.version
      && buffer.base === entry.base && buffer.disk === entry.disk && buffer.status === entry.status && buffer.composing === entry.composing
  })
}

export function workspaceRelativeLink(file: string, href: string): string | undefined {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return undefined
  let decoded: string
  try { decoded = decodeURIComponent(href.split(/[?#]/)[0]!) } catch { return undefined }
  if (!decoded || decoded.startsWith('/') || decoded.includes('\\')) return undefined
  const parts = file.split('/').slice(0, -1)
  for (const part of decoded.split('/')) {
    if (part === '..') { if (!parts.length) return undefined; parts.pop() }
    else if (part !== '.' && part !== '') parts.push(part)
  }
  return parts.join('/')
}

/** One-based positions in the editor's normalized document. A long column
 * lands at the end of its line, never on a different line. */
export function filePosition(doc: { lines: number; line(n: number): { from: number; to: number } }, line: number, column = 1) {
  if (!Number.isSafeInteger(line) || line < 1 || line > doc.lines) return undefined
  const { from, to } = doc.line(line)
  return { from, anchor: Math.min(to, from + Math.max(0, column - 1)) }
}
