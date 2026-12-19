import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadKeybindingsConfig } from '../src/config/keybindings.js'

test('doubleTapWindow accepts integers from 100 to 1000 and otherwise defaults to 300', async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-keybindings-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const dir = path.join(cwd, '.hanekawa')
  await mkdir(dir)
  const file = path.join(dir, 'keybindings.json')
  assert.equal(loadKeybindingsConfig(cwd).doubleTapWindow, 300)
  await writeFile(file, '{')
  assert.equal(loadKeybindingsConfig(cwd).doubleTapWindow, 300)

  for (const value of [100, 450, 1000]) {
    await writeFile(file, JSON.stringify({ doubleTapWindow: value }))
    assert.equal(loadKeybindingsConfig(cwd).doubleTapWindow, value)
  }
  for (const value of [99, 1001, 250.5, '400', null, undefined, true, [400], {}]) {
    await writeFile(file, JSON.stringify({ doubleTapWindow: value }))
    assert.equal(loadKeybindingsConfig(cwd).doubleTapWindow, 300, String(value))
  }
})
