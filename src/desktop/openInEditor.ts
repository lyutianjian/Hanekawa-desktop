import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'

/**
 * Where in the project to point the editor: one file, and the line to go to.
 *
 * `path` is absolute and already bounded to the project by the caller — the
 * host resolved a renderer-relative path against the project's real cwd before
 * handing it here. `line` is a Grep hit's own line; without it the file itself
 * opens, and `-g` is deliberately not used for that (see below).
 */
export interface EditorTarget {
  readonly path: string
  readonly line?: number
}

export interface SpawnOptions {
  detached: boolean
  stdio: 'ignore'
  windowsHide?: boolean
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface OpenInEditorOptions {
  editor: { name: string; command: string; goto: boolean }
  spawn?: SpawnLike
  /** Injected so both branches are testable from either host. */
  platform?: NodeJS.Platform
  /** The watchdog below. Exposed only so a test does not have to wait for it. */
  graceMs?: number
}

/** How long a launcher may stay alive before it is assumed to have worked. */
const DEFAULT_GRACE_MS = 5000

// A CLI reports launch errors on exit. A GUI executable may stay alive for the
// entire editing session, so release it after the grace period.
export function openInEditor(
  cwd: string,
  target: EditorTarget | undefined,
  options: OpenInEditorOptions,
): Promise<void> {
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnLike)
  const editor = options.editor
  const windows = (options.platform ?? process.platform) === 'win32'

  const file = target?.path ?? cwd
  const location = target?.line === undefined ? file : `${file}:${target.line}`
  const args = target?.line !== undefined && editor.goto ? ['-g', location] : [location]

  return new Promise<void>((resolve, reject) => {
    const child = spawn(editor.command, args, {
      ...(windows ? { windowsHide: true } : {}),
      detached: true,
      stdio: 'ignore',
    })

    let settled = false
    const settle = (outcome: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      outcome()
    }

    // Unreferenced: this timer must never be the reason the process stays up.
    const watchdog = setTimeout(() => {
      settle(() => {
        child.unref()
        resolve()
      })
    }, options.graceMs ?? DEFAULT_GRACE_MS)
    watchdog.unref?.()

    child.once('error', (error: NodeJS.ErrnoException) => {
      settle(() => reject(new Error(`无法打开 ${editor.name}：${error.message}`)))
    })
    child.once('exit', (code: number | null) => {
      settle(() => {
        child.unref()
        if (code === 0 || code === null) resolve()
        else reject(new Error(`无法打开 ${editor.name}（退出码 ${code}）`))
      })
    })
  })
}
