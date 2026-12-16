import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { PermissionGate } from '../src/harness/permissions.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { ToolContext } from '../src/harness/types.js'
import { FileHistoryService } from '../src/services/fileHistory/fileHistoryService.js'
import { buildFileToolPreview } from '../src/services/fileToolPreview.js'
import { editFileTool } from '../src/tools/FileEditTool/FileEditTool.js'
import { multiEditTool } from '../src/tools/MultiEditTool/MultiEditTool.js'

async function setup(t: TestContext) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'edit-locations-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const context: ToolContext = { cwd, sessionId: path.basename(cwd), readFiles: new Set() }
  const runner = new ToolRunner([editFileTool, multiEditTool],
    new PermissionGate(async () => true, [], { cwd, mode: 'default' }), { onRecord: async () => {} })
  let calls = 0
  const run = (name: string, input: unknown) => runner.run({ name, input, id: String(++calls) }, context)
  return { cwd, context, run, file: path.join(cwd, 'a.txt') }
}

const edit = (oldString: string, newString = 'done') => ({ oldString, newString })

for (const name of ['Edit', 'MultiEdit']) {
  test(name + ' uses whole original ranges, preserves UTF-16LE BOM/CRLF and rewinds', async t => {
    const { cwd, file, context, run } = await setup(t)
    const history = new FileHistoryService(cwd, context.sessionId)
    await history.init()
    await history.makeSnapshot('before')
    context.trackFileEdit = filePath => history.trackEdit(filePath)
    const initial = '前😀\r\nalpha  \r\nbeta   \r\n尾\r\n'
    const bytes = Buffer.from('\uFEFF' + initial, 'utf16le')
    await writeFile(file, bytes)
    const item = edit('alpha\nbeta', '🔥$&')
    const input = name === 'Edit' ? { filePath: file, ...item }
      : { filePath: file, edits: [edit('尾', '末'), item, edit('前', '首')] }
    const expected = name === 'Edit' ? '前😀\r\n🔥$&\r\n尾\r\n' : '首😀\r\n🔥$&\r\n末\r\n'
    const preview = buildFileToolPreview(name, input, { cwd })
    assert.ok(preview?.kind === 'diff')
    assert.equal(preview.newText, expected.replaceAll('\r\n', '\n'))
    const result = await run(name, input)
    assert.equal(result.ok, true, result.content)
    assert.deepEqual(await readFile(file), Buffer.from('\uFEFF' + expected, 'utf16le'))
    assert.equal((await history.rewindTo('before')).success, true)
    assert.deepEqual(await readFile(file), bytes)
  })

  test(name + ' previews and writes the same uniform space shift', async t => {
    const { cwd, run } = await setup(t)
    const filePath = path.join(cwd, 'provider.ts')
    const assignment = 'call.name = toolDelta.function.name'
    for (const [text, oldString, newString, expected] of [
      [`        ${assignment}`, `          ${assignment}`, `          ${assignment}\n            emit()`, `        ${assignment}\n          emit()`],
      ['    if (x)\n      f()\n', '  if (x)\n    f()\n', '  if (x)\n\n    g()\n', '    if (x)\n\n      g()\n'],
      ['  remove()\n', '    remove()\n', '', ''],
    ] as const) {
      await writeFile(filePath, 'before\n' + text + '\nafter')
      const item = edit(oldString, newString)
      const input = name === 'Edit' ? { filePath, ...item } : { filePath, edits: [edit('before', 'start'), item] }
      const output = (name === 'Edit' ? 'before' : 'start') + '\n' + expected + '\nafter'
      const preview = buildFileToolPreview(name, input, { cwd })
      assert.ok(preview?.kind === 'diff')
      assert.equal(preview.newText, output)
      const result = await run(name, input)
      assert.ok(result.ok, result.content)
      assert.equal(await readFile(filePath, 'utf8'), output)
    }
  })

  test(name + ' refuses unsafe indentation shifts', async t => {
    const { cwd, run } = await setup(t)
    const filePath = path.join(cwd, 'code.ts')
    for (const [text, oldString, newString, replaceAll = false] of [
      ['  f()\n f()', '    f()', '    g()'],
      ['  f()\n   g()', '    f()\n    g()', '    h()'],
      ['  f()', '    f()', '    g()\nh()'],
      ['  f()', '    f()', '    g()', true],
      ['\tf()', '    f()', '    g()'],
      ['  f()', '    f()', '\tg()'],
      ['  f() extra', '    f()', '    g()'],
      ['  f() ', '    f()', '    g()'],
      ['  f()', '    f()\n', '    g()'],
    ] as const) {
      const original = 'before\n' + text
      await writeFile(filePath, original)
      const item = { ...edit(oldString, newString), replaceAll }
      const input = name === 'Edit' ? { filePath, ...item } : { filePath, edits: [edit('before'), item] }
      assert.equal((await run(name, input)).ok, false, text)
      assert.equal(await readFile(filePath, 'utf8'), original)
    }
  })

  test(name + ' rejects ambiguous, partial or sensitive matches before backup', async t => {
    const { cwd, context, run } = await setup(t)
    let backups = 0
    context.trackFileEdit = async () => { backups++ }
    const cases: [string, string, string, boolean?][] = [
      ...['Makefile', 'a.md', 'a.tsv', 'a.py', 'a.yml', 'a.yaml', 'a.ts'].map((file): [string, string, string] =>
        [file, 'alpha  \nbeta', 'alpha\nbeta']),
      ['a.txt', 'alpha  \nbeta\nalpha \nbeta', 'alpha\nbeta'],
      ['a.txt', 'prefix alpha  \nbeta', 'alpha\nbeta'],
      ['a.txt', 'alpha  \nbeta suffix', 'alpha\nbeta'],
      ['a.txt', 'alpha  \nbeta', 'alpha\nbeta', true],
      ['a.txt', 'alpha  \nbeta', 'alpha\nbeta\n'],
      ['a.txt', 'alpha  \n\tbeta', 'alpha\n\tbeta'],
      ['a.txt', 'alpha\t\nbeta\nalpha  \nbeta', 'alpha\nbeta'],
      ['a.txt', 'alpha　\nbeta', 'alpha\nbeta'],
      ['a.txt', '1 alpha  \nbeta', '1 alpha\nbeta'],
      ['a.txt', '1\talpha  \nbeta', '1\talpha\nbeta'],
      ['a.txt', 'alpha  \n  beta', 'alpha\nbeta'],
      ['a.txt', 'alpha—beta', 'alpha-beta'],
      ['a.txt', 'alpha−beta', 'alpha-beta'],
      ['a.txt', '“alpha”  \nbeta', '"alpha"\nbeta'],
    ]
    for (const [base, text, oldString, replaceAll = false] of cases) {
      const filePath = path.join(cwd, base)
      const bytes = Buffer.from(text)
      await writeFile(filePath, bytes)
      const item = { ...edit(oldString), replaceAll }
      const result = await run(name, name === 'Edit' ? { filePath, ...item } : { filePath, edits: [item] })
      assert.equal(result.ok, false, base + ': ' + text)
      if (text.includes('alpha \nbeta')) assert.match(result.content, /Match 2 at line 3/)
      assert.deepEqual(await readFile(filePath), bytes)
    }
    assert.equal(backups, 0)
  })

  test(name + ' refuses an in-place save during backup and a symlink target', async t => {
    const { context, file, run } = await setup(t)
    await writeFile(file, 'alpha  \nbeta')
    const item = edit('alpha\nbeta')
    const apply = (filePath: string) => run(name, name === 'Edit' ? { filePath, ...item } : { filePath, edits: [item] })
    context.trackFileEdit = async () => writeFile(file, 'other  \ntext')
    assert.equal((await apply(file)).ok, false)
    assert.equal(await readFile(file, 'utf8'), 'other  \ntext')
    if (process.platform === 'win32') return
    delete context.trackFileEdit
    await writeFile(file, 'alpha  \nbeta')
    const link = file + '.txt'
    await symlink(file, link)
    assert.equal((await apply(link)).ok, false)
    assert.equal(await readFile(file, 'utf8'), 'alpha  \nbeta')
  })
}

test('MultiEdit checks overlaps against the actual indented range', async t => {
  const { file, run } = await setup(t)
  await writeFile(file, '  f()')
  const result = await run('MultiEdit', { filePath: file, edits: [edit('    f()', '    g()'), edit('  ')] })
  assert.equal(result.ok, false)
  assert.match(result.content, /Overlapping edits/)
  assert.equal(await readFile(file, 'utf8'), '  f()')
})

test('MultiEdit combines indexed failures, including nested overlaps in surplus spaces, with bounded excerpts', async t => {
  const { file, context, run } = await setup(t)
  const bytes = Buffer.from('alpha       \nbeta   \ntwice twice\n' + 'x'.repeat(50_000))
  await writeFile(file, bytes)
  let backups = 0
  context.trackFileEdit = async () => { backups++ }
  const result = await run('MultiEdit', { filePath: file, edits: [
    edit('alpha\nbeta'), edit('eta   '), edit(''), edit('twice'), edit('absent'), edit('alp'),
    ...Array.from({ length: 50 }, () => edit('x'.repeat(8000))),
  ] })
  assert.equal(result.ok, false)
  assert.match(result.content, /edits\[2\].oldString must not be empty/)
  assert.match(result.content, /Found 2 matches for edits\[3\]/)
  assert.match(result.content, /not found in file \(edits\[4\]/)
  assert.match(result.content, /additional issues omitted/)
  assert.ok(result.content.length < 10_000)
  const overlap = await run('MultiEdit', { filePath: file, edits: [
    edit('alpha\nbeta'), edit('eta   '), edit(''), edit('twice'), edit('absent'), edit('alp'),
  ] })
  assert.match(overlap.content, /edits\[0\].*overlaps with edits\[1\]/)
  assert.match(overlap.content, /edits\[0\].*overlaps with edits\[5\]/)
  assert.match(overlap.content, /edits\[2\]/)
  assert.equal(backups, 0)
  assert.deepEqual(await readFile(file), bytes)
})

test('exact substrings win; quote fallback preserves style; shorter ranges and adjacent edits stay literal', async t => {
  const { file, run } = await setup(t)
  await writeFile(file, 'alpha \nbeta\nprealpha\nbetapost\n“yes” “yes”\nend\n尾')
  const result = await run('MultiEdit', { filePath: file, edits: [
    edit('alpha\nbeta', 'X'), { ...edit('"yes"', '"ok"'), replaceAll: true },
    edit('end   \n', '$1\n'), edit('尾', '末'),
  ] })
  assert.equal(result.ok, true, result.content)
  assert.deepEqual(await readFile(file), Buffer.from('alpha \nbeta\npreXpost\n“ok” “ok”\n$1\n末'))
})
