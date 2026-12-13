// Run after closing all writers and building the current version.
import { deepStrictEqual } from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { SqliteIndex } from '../dist/sessions/sqliteIndex.js'
import { positionOf, unchanged } from '../dist/sessions/transcript.js'

if (process.argv.length !== 3) throw new Error('用法：node scripts/export-session-index.mjs <会话目录>')
const dir = resolve(process.argv[2])
const index = new SqliteIndex(dir)
if ((await index.pendingDeletes()).length) throw new Error('有待完成的删除，请先用当前版本打开项目恢复。')
for (const [id, position] of await index.positions()) {
  const current = await positionOf(join(dir, id + '.jsonl'))
  if (current ? !unchanged(position, current) : position) {
    throw new Error(`会话 ${id} 尚未同步，请先用当前版本打开项目恢复。`)
  }
}
const output = join(dir, 'index.json.rollback')
const sessions = await index.list()
await writeFile(output, JSON.stringify({ sessions }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
deepStrictEqual(JSON.parse(await readFile(output, 'utf8')), { sessions: await index.list() })
console.log(`已导出并核对 ${sessions.length} 个会话，文件位于 ${output}`)
