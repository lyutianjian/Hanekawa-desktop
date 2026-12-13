import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { ToolContext } from '../src/harness/types.js'
import { editFileTool } from '../src/tools/FileEditTool/FileEditTool.js'
import { readFileTool } from '../src/tools/FileReadTool/FileReadTool.js'
import { indexedView, LineIndexCache } from '../src/tools/FileReadTool/lineIndex.js'
import { readPageState } from '../src/tools/fileState.js'

async function fixture(content: string | Buffer) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'read-page-'))
  const context: ToolContext = { cwd, readFiles: new Set(), sessionId: 'read' }
  const filePath = path.join(cwd, 'file')
  await writeFile(filePath, content)
  const page = (offset = 1, limit?: number) => readFileTool.execute({ filePath, offset, limit }, context)
  return { context, filePath, page }
}

test('100k lines reuse one verified read and one index until the disk changes', async () => {
  const { context, filePath, page } = await fixture('内容\n'.repeat(100_000))
  const state = await readPageState(filePath, context)
  const view = indexedView(filePath, state, context)
  for (const offset of [1, 1234, 99999, 100000]) {
    const result = await page(offset, 1)
    assert.equal(result.content, `${String(offset).padStart(6)}\t内容\n\n[Showing lines ${offset}-${offset} of 100000. Use offset/limit to read another range.]`)
    assert.equal(context.readFileState?.get(filePath), state)
    assert.equal(indexedView(filePath, state, context).starts, view.starts)
  }
  assert.equal((await page(100001)).errorCode, 'invalid_input')
  const other = { ...context, sessionId: 'other', readFiles: new Set<string>(), readFileState: new Map() }
  assert.notEqual(await readPageState(filePath, other), state)
  await writeFile(filePath, '改动\n'.repeat(100_000))
  assert.match((await page(1, 1)).content, /改动/)
  await writeFile(filePath + '.new', '还原\n'.repeat(100_000))
  await rename(filePath + '.new', filePath)
  assert.match((await page(100000, 1)).content, /还原/)
})

test('empty, blank and final lines match cat-style numbering', async () => {
  for (const [raw, expected] of [['', ''], ['\n', '     1\t'], ['中\n\n', '     1\t中\n     2\t'], ['a\r\nb', '     1\ta\n     2\tb']]) {
    const { page } = await fixture(raw)
    assert.equal((await page()).content, expected)
  }
})

test('display changes rebuild offsets without modifying the original', async () => {
  const { context, filePath, page } = await fixture('secret\nend')
  let revision = 0
  let calls = 0
  context.redactionRevision = () => revision
  context.redactToolOutput = text => {
    calls++
    return revision ? text.replace('secret', 'hidden\nkey') : text
  }
  await page()
  await page()
  assert.equal(calls, 1)
  revision++
  assert.equal((await page()).content, '     1\thidden\n     2\tkey\n     3\tend')
  assert.equal(context.readFileState?.get(filePath)?.content, 'secret\nend')
  delete context.redactionRevision
  revision = 0
  assert.match((await page()).content, /secret/)
  revision++
  assert.doesNotMatch((await page()).content, /secret/)
})

test('LRU evicts only the offsets, preserving cross-window UTF-16LE edits and CRLF', async () => {
  const { context, filePath, page } = await fixture(Buffer.from('\ufeff甲\r\n乙\r\n', 'utf16le'))
  await page(1, 1)
  const state = context.readFileState!.get(filePath)!
  const cache = new LineIndexCache(16)
  const first = cache.get(filePath, state, context)
  const second = cache.get(filePath + '2', state, context)
  assert.equal(cache.get(filePath, state, context).starts, first.starts)
  cache.get(filePath + '3', state, context)
  assert.notEqual(cache.get(filePath + '2', state, context).starts, second.starts)
  assert.equal(state.content, '甲\n乙\n')
  const edit = await editFileTool.execute({ filePath, oldString: '乙', newString: '丙' }, context)
  assert.equal(edit.ok, true)
  assert.deepEqual(await readFile(filePath), Buffer.from('\ufeff甲\r\n丙\r\n', 'utf16le'))
  assert.match((await page(2)).content, /丙/)
})
