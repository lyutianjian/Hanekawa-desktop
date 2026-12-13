import { execFile } from 'node:child_process'
import { basename, dirname } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function githubRepository(remote: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote)
  if (!match || match.slice(1).some(part => part === '.' || part === '..')) return undefined
  return `https://github.com/${match[1]}/${match[2]}`
}

export async function githubFileUrl(file: string): Promise<string | undefined> {
  const git = async (...args: string[]) => (await run('git', args, { cwd: dirname(file), timeout: 3000, windowsHide: true })).stdout
  try {
    const repository = githubRepository((await git('remote', 'get-url', 'origin')).trim())
    if (!repository) return undefined
    const commit = (await git('rev-parse', '--verify', 'HEAD')).trim()
    const path = await git('--literal-pathspecs', 'ls-tree', '-z', '--full-name', '--name-only', commit, '--', basename(file))
    if (!path) return undefined
    return `${repository}/blob/${commit}/${path.slice(0, -1).split('/').map(encodeURIComponent).join('/')}`
  } catch {
    // A directory without Git, an origin or a commit has no remote file to offer.
    return undefined
  }
}
