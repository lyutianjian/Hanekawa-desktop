import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PermissionGate } from '../src/harness/permissions.js'
import { planToolBatch } from '../src/harness/toolBatchPlan.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { Tool, ToolCall } from '../src/harness/types.js'
import { createAgentTool } from '../src/tools/AgentTool/AgentTool.js'
import { askUserQuestionTool } from '../src/tools/AskUserQuestionTool/AskUserQuestionTool.js'
import { bashTool } from '../src/tools/BashTool/BashTool.js'
import { createBrowserTool } from '../src/tools/BrowserTool/BrowserTool.js'
import { createComputerTool } from '../src/tools/ComputerTool/ComputerTool.js'
import { deleteFileTool } from '../src/tools/FileDeleteTool/FileDeleteTool.js'
import { editFileTool } from '../src/tools/FileEditTool/FileEditTool.js'
import { readFileTool } from '../src/tools/FileReadTool/FileReadTool.js'
import { writeFileTool } from '../src/tools/FileWriteTool/FileWriteTool.js'
import { globTool } from '../src/tools/GlobTool/GlobTool.js'
import { grepTool } from '../src/tools/GrepTool/GrepTool.js'
import { multiEditTool } from '../src/tools/MultiEditTool/MultiEditTool.js'
import { notebookEditTool } from '../src/tools/NotebookEditTool/NotebookEditTool.js'

type Request = Pick<ToolCall, 'name' | 'input'>
const read = (filePath: string) => ({ name: 'Read', input: { file_path: filePath } })
const edit = (filePath: string) => ({ name: 'Edit', input: { filePath, oldString: 'a', newString: 'b' } })
const write = (filePath: string) => ({ name: 'Write', input: { filePath, content: 'b' } })
const remove = (filePath: string) => ({ name: 'Delete', input: { filePath } })

async function fixture(extra: Tool[] = []) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'tool-plan-'))
  const file = (name: string) => path.join(cwd, name)
  await mkdir(file('dir'))
  for (const name of ['a', 'b', 'dir/c', 'n.ipynb']) await writeFile(file(name), 'a')
  const fail = async (): Promise<never> => { throw new Error('planning must not run tools or prompt') }
  const tools = [
    ...extra, readFileTool, editFileTool, multiEditTool, writeFileTool, notebookEditTool, deleteFileTool,
    grepTool, globTool, bashTool, askUserQuestionTool,
    createAgentTool({ cwd, model: 'fake', provider: { name: 'fake', createMessage: fail }, tools: () => [], permissionPrompt: fail }),
    createBrowserTool({} as Parameters<typeof createBrowserTool>[0]),
    createComputerTool({} as Parameters<typeof createComputerTool>[0]),
  ]
  const runner = new ToolRunner(tools, new PermissionGate(fail, [], { cwd }), { onRecord: fail })
  const prepare = (calls: Request[]) => calls.map((call, i) => runner.prepareModelCall({ ...call, id: String(i) }, tools))
  const plan = (...calls: Request[]) => planToolBatch(prepare(calls), { cwd }, runner)
  return { cwd, file, runner, prepare, plan }
}

test('independent paths share a wave; a blocked predecessor still excludes a later conflicting call', async () => {
  const { plan, file } = await fixture()
  assert.deepEqual(await plan(), [])
  assert.deepEqual(await plan(read('a'), edit('b'), read('b'), edit('a')), [0, 1])
  assert.deepEqual(await plan(read('b'), edit('a')), [0, 1])
  assert.deepEqual(await plan(read('a'), edit('a'), read('a'), edit('b')), [0, 3])
  assert.deepEqual(await plan(edit('a'), read('a'), edit('a'), read('b')), [0, 3])
  assert.deepEqual(await plan(edit('a'), edit('b'), edit('dir/../a'), read(file('b'))), [0, 1])
  const notebook = { name: 'NotebookEdit', input: { notebook_path: 'n.ipynb', new_source: 'b' } }
  const multi = { name: 'MultiEdit', input: { filePath: 'b', edits: [{ oldString: 'a', newString: 'b' }] } }
  assert.deepEqual(await plan(notebook, multi, remove('a'), write('dir/c'), read('n.ipynb'), edit('b'), edit('a')), [0, 1, 2, 3])
})

test('fresh identities cover hard links and replacements; no proof on missing paths', async () => {
  const { plan, file, runner, cwd, prepare } = await fixture()
  await link(file('a'), file('hard'))
  assert.deepEqual(await plan(read('hard'), edit('a')), [0])
  assert.deepEqual(await plan(edit('hard'), edit('a')), [0])
  const pair = prepare([edit('a'), edit('b')])
  assert.deepEqual(await planToolBatch(pair, { cwd }, runner), [0, 1])
  await rename(file('hard'), file('b'))
  assert.deepEqual(await planToolBatch(pair, { cwd }, runner), [0])
  assert.deepEqual(await plan(write('new'), write('./new'), read('new')), [0])
  assert.deepEqual(await plan(write('new/child'), write('new')), [0])
  assert.deepEqual(await plan(read('missing'), read('a'), edit('b')), [0, 1])
  assert.deepEqual(await plan(edit('a'), write('dir'), edit('b')), [0])
})

test('Read follows links, Delete unlinks its leaf and must also cover accesses through it', { skip: process.platform === 'win32' }, async () => {
  const { plan, file } = await fixture()
  await symlink('dir', file('alias'))
  await symlink('a', file('leaf'))
  await symlink('leaf', file('chain'))
  assert.deepEqual(await plan(read('chain'), edit('a'), edit('b')), [0, 2])
  assert.deepEqual(await plan(edit('alias/c'), remove('dir/c'), read('a')), [0, 2])
  assert.deepEqual(await plan(remove('leaf'), read('chain'), edit('a')), [0])
  assert.deepEqual(await plan(read('dir/c'), remove('alias'), edit('alias/c')), [0])
  assert.deepEqual(await plan(edit('leaf'), read('b')), [0])
  await unlink(file('alias'))
  await symlink('.', file('alias'))
  assert.deepEqual(await plan(edit('alias/a'), read('leaf')), [0])
  await unlink(file('leaf'))
  assert.deepEqual(await plan(read('chain'), write('leaf')), [0])
})

test('input-sensitive safe reads retain their old grouping, never crossing writes or global barriers', async () => {
  const { plan, runner, prepare, cwd } = await fixture()
  const reads = [
    read('a'), { name: 'Grep', input: { pattern: 'a' } }, { name: 'Glob', input: { pattern: '*' } },
    { name: 'Bash', input: { command: 'pwd' } }, { name: 'Agent', input: { task: 'map', subagent_type: 'explore' } },
    { name: 'Browser', input: { action: 'batch', actions: [{ action: 'browser.get_state' }] } },
  ]
  assert.deepEqual(await plan(...reads), [0, 1, 2, 3, 4, 5])
  for (const broad of reads.slice(1)) {
    assert.deepEqual(await plan(broad, edit('b'), read('b')), [0])
    assert.deepEqual(await plan(edit('b'), broad), [0])
    assert.deepEqual(await plan(edit('a'), broad, edit('b')), [0])
  }
  for (const barrier of [
    { name: 'Computer', input: { operation: 'get_state' } },
    { name: 'Browser', input: { operation: 'batch', steps: [{ operation: 'browser.get_state' }, { operation: 'page.click' }] } },
    { name: 'Agent', input: { subagent_type: 'unknown' } },
    { name: 'Bash', input: { command: 'echo hello > new.txt' } },
    { name: 'AskUserQuestion', input: {} }, { name: 'Unknown', input: {} },
  ]) {
    assert.deepEqual(await plan(read('a'), barrier, edit('b')), [0], barrier.name)
    assert.deepEqual(await plan(barrier, read('a')), [0], barrier.name)
  }
  const malformed = prepare([read('a'), edit('b'), read('a')])
  malformed[1] = runner.prepareModelCall({ id: '1', ...edit('b'), inputError: 'invalid_json' }, [editFileTool])
  assert.deepEqual(await planToolBatch(malformed, { cwd }, runner), [0])
  runner.isReadonlyCall = () => { throw new Error('classification unavailable') }
  assert.deepEqual(await plan(read('a'), reads[3], read('b')), [0])
})

test('tool names alone do not confer file independence; classifier errors fail closed', async () => {
  const { plan } = await fixture([
    { ...editFileTool },
    { ...readFileTool, name: 'Broken', isConcurrencySafeInput() { throw new Error('broken') } },
  ])
  assert.deepEqual(await plan(read('a'), edit('b')), [0])
  assert.deepEqual(await plan(read('a'), { name: 'Broken', input: {} }, read('a')), [0])
})

test('deferred tasks drain each wave before barriers and never exceed ten active calls', async () => {
  const { cwd, runner, prepare } = await fixture()
  let pending = prepare([
    read('a'), edit('b'), read('b'), edit('a'), { name: 'Unknown', input: {} },
    ...Array.from({ length: 12 }, () => read('a')),
  ])
  const started: number[] = []
  let active = 0
  let peak = 0
  for (const expected of [[0, 1], [2, 3], [4], [5, 6, 7, 8, 9, 10, 11, 12, 13, 14], [15, 16]]) {
    const ready = await planToolBatch(pending, { cwd }, runner)
    const release: Array<() => void> = []
    const tasks = ready.map(async (index, i) => {
      started.push(Number(pending[index].call.id))
      peak = Math.max(++active, peak)
      await new Promise<void>(resolve => { release[i] = resolve })
      --active
    })
    assert.deepEqual(started.splice(0), expected)
    for (let i = tasks.length - 1; i >= 0; --i) {
      release[i]()
      await tasks[i]
      assert.equal(active, i)
    }
    pending = pending.filter((_, i) => !ready.includes(i))
  }
  assert.equal(peak, 10)
  assert.equal(pending.length, 0)
})
