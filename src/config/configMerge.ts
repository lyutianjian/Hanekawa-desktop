import { isDeepStrictEqual as equal } from 'node:util'
import type { Config } from './service.js'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Merge independent JSON fields. Lists and credentials are indivisible values. */
function merge(base: unknown, edit: unknown, disk: unknown, path: string[]): unknown {
  if (equal(edit, base) || equal(edit, disk)) return disk
  if (equal(disk, base)) return edit
  const newEntry = base === undefined && path.length === 2 && (path[0] === 'endpoints' || path[0] === 'models')
  if (record(edit) && record(disk) && (record(base) || base === undefined) && !newEntry && path.at(-1) !== 'auth') {
    const entries: [string, unknown][] = []
    const keys = new Set([...Object.keys(disk), ...Object.keys(edit)])
    for (const key of keys) {
      const value = merge(base?.[key], edit[key], disk[key], [...path, key])
      if (value !== undefined) entries.push([key, value])
    }
    return Object.fromEntries(entries)
  }
  // Never include values: an endpoint may contain credentials.
  throw new Error(`配置项「${path.join('.')}」已被其他操作修改，已保留原文件。`)
}

export function mergeConfigEdit(base: Config, edit: Config, disk: Config): Config {
  const next = merge(base, edit, disk, []) as Config
  const routes = next.routing ?? {}
  const references = [
    next.defaultModel, next.fallbackModel, next.compactModel,
    ...Object.values(routes), ...Object.values(next.routing?.subagent ?? {}),
  ]
  for (const key of references) {
    if (typeof key === 'string' && key !== 'inherit' && !next.models[key] && (disk.models[key] || edit.models[key])) {
      throw new Error(`模型「${key}」已被其他操作修改，无法保留对它的引用。`)
    }
  }
  for (const { endpoint } of Object.values(next.models)) {
    if (endpoint && !next.endpoints?.[endpoint] && (disk.endpoints?.[endpoint] || edit.endpoints?.[endpoint])) {
      throw new Error(`服务商「${endpoint}」已被其他操作修改，无法保留对它的引用。`)
    }
  }
  return next
}
