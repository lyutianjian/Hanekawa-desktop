import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { SessionStore } from '../src/sessions/service.js'
import { getSessionsDir } from '../src/utils/paths.js'

test('session append milliseconds, first append then two warmups and 30 samples', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  console.log(os.platform(), os.release(), os.arch(), process.version, git('rev-parse', '--short', 'HEAD'), git('status', '--short'))
  const root = await mkdtemp(path.join(os.tmpdir(), 'sessions-bench-'))
  try {
    for (const size of [1, 100, 1000, 3000]) {
      const cwd = path.join(root, String(size))
      const dir = getSessionsDir(cwd)
      await mkdir(dir, { recursive: true })
      const createdAt = '2026-01-01T00:00:00.000Z'
      const record = { type: 'message', role: 'user', id: 'first', content: 'hello', createdAt } as const
      const sessions = Array.from({ length: size }, (_, i) => {
        const id = String(i).padStart(12, '0')
        return { id, shortId: id, createdAt, updatedAt: createdAt, messageCount: 1, title: 'hello' }
      })
      await writeFile(path.join(dir, 'index.json'), JSON.stringify({ sessions }, null, 2))
      for (let i = 0; i < size; i += 50) {
        await Promise.all(sessions.slice(i, i + 50).map(({ id }) =>
          writeFile(path.join(dir, id + '.jsonl'), JSON.stringify(record) + '\n')))
      }
      const store = new SessionStore(cwd)
      const start = performance.now()
      await store.init()
      const init = performance.now() - start
      const times = []
      const target = sessions[0]!.id
      for (let i = 0; i < 33; i++) {
        const before = performance.now()
        await store.appendRecord(target, { ...record, id: String(i) })
        times.push(performance.now() - before)
      }
      const sorted = times.slice(3).sort((a, b) => a - b)
      assert.equal((await store.load(target))?.messageCount, 34)
      assert.equal((await store.list()).length, size)
      console.log({ size, init, cold: times[0], p50: sorted[14], p95: sorted[28], peakRSSKiB: process.resourceUsage().maxRSS })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
