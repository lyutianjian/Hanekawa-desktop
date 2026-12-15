import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { PermissionGate, permissionRulesFromSettings, type PermissionRequest } from '../src/harness/permissions.js'
import { classifyToolCall, createRiskContext } from '../src/harness/risk/index.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { ToolContext } from '../src/harness/types.js'
import { formatPermissionInputBlock } from '../src/runtime/permissionPresentation.js'
import { toPermissionDto } from '../src/runtime/protocol/permissionDto.js'
import { BackgroundTaskRegistry } from '../src/services/backgroundTasks/registry.js'
import { FileHistoryService } from '../src/services/fileHistory/fileHistoryService.js'
import { bashTool, createBashTool } from '../src/tools/BashTool/BashTool.js'
import { getToolResultSpillDir } from '../src/utils/paths.js'

async function setup(t: TestContext, onApprove?: (request: PermissionRequest) => Promise<boolean>) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bash-cwd-')))
  const registry = new BackgroundTaskRegistry()
  t.after(async () => {
    await registry.stopAll()
    await rm(cwd, { recursive: true, force: true })
  })
  const sub = path.join(cwd, 'sub')
  await mkdir(sub)
  const context: ToolContext = { cwd, projectDir: path.join(cwd, 'project'), sessionId: path.basename(cwd), readFiles: new Set() }
  const gate = new PermissionGate(onApprove ?? (async () => true),
    permissionRulesFromSettings({ deny: ['Read(sub/private)', 'Edit(sub/blocked)'] }), { cwd, mode: 'default' })
  const runner = new ToolRunner([createBashTool(registry)], gate, { onRecord: async () => {} })
  let calls = 0
  const run = (input: unknown) => runner.run({ name: 'Bash', input, id: String(++calls) }, context)
  return { cwd, sub, context, run, registry }
}

test('Bash workdir is scoped to one call, visible in approval, and rewinds through the session', async t => {
  const prompts: PermissionRequest[] = []
  const { cwd, sub, context, run } = await setup(t, async request => { prompts.push(request); return true })
  const history = new FileHistoryService(cwd, context.sessionId)
  await history.init()
  await history.makeSnapshot('before')
  context.trackFileEdit = file => history.trackEdit(file)
  const target = path.join(sub, 'item')
  await writeFile(target, 'prior')
  const result = await run({ workdir: 'sub', command: 'echo updated > item', description: 'Change item' })
  assert.ok(result.ok, result.content)
  assert.equal((await readFile(target, 'utf8')).trim(), 'updated')
  assert.deepEqual(prompts[0]?.input, { command: 'echo updated > item', cwd: sub, description: 'Change item' })
  const block = formatPermissionInputBlock(toPermissionDto(prompts[0]!, { cwd }))
  assert.ok(block.kind === 'bash' && block.description?.includes(sub))
  assert.equal(prompts[0]?.alwaysAllowRule, undefined)
  assert.equal((await history.rewindTo('before')).success, true)
  assert.equal(await readFile(target, 'utf8'), 'prior')
  assert.equal((await run({ command: 'node -p "process.cwd()"' })).content.trim(), cwd)
})

test('denials cover the physical directory, its aliases, and relative paths', async t => {
  const { cwd, sub, run } = await setup(t)
  await symlink(sub, path.join(cwd, 'alias'), 'junction')
  await symlink(path.join(sub, 'private'), path.join(sub, 'link'))
  await writeFile(path.join(sub, 'private'), 'private')
  for (const dir of ['sub', sub, 'alias']) {
    for (const command of ['cat private', 'cat link', 'echo changed > blocked']) {
      assert.equal((await run({ cwd: dir, command })).errorCode, 'permission_denied')
    }
  }
  for (const dir of ['', ' ', 'missing', 'sub/private', 'sub\u0000', './bad\npath', 'missing/../sub']) {
    assert.equal((await run({ cwd: dir, command: 'pwd' })).ok, false, dir)
  }
  assert.equal((await run({ cwd: 'sub', workdir: '.', command: 'pwd' })).errorCode, 'invalid_input')
  const ctx = createRiskContext({ cwd: sub })
  ctx.workspaceRoots = [sub] // Test temp directories would otherwise be ordinary workspace roots.
  const risk = classifyToolCall(bashTool, { command: 'echo changed > x', cwd: '..' }, ctx)
  assert.equal(risk.level, 'risky')
  assert.ok(risk.reasons.some(r => r.code === 'outside_write'))
  assert.deepEqual(ctx.workspaceRoots, [sub])
})

test('directory and target swaps during approval or history cannot redirect a write', async t => {
  let swap = async () => {}
  const { cwd, sub, context, run } = await setup(t, async () => { await swap(); return true })
  const destination = path.join(cwd, 'other')
  await mkdir(destination)
  const dir = path.join(cwd, 'active')
  await symlink(sub, dir, 'junction')
  swap = async () => {
    await rename(dir, dir + '-old')
    await symlink(destination, dir, 'junction')
  }
  const command = 'echo changed > item'
  assert.equal((await run({ cwd: 'active', command })).errorCode, 'precondition_failed')
  swap = async () => {}
  const target = path.join(destination, 'protected')
  await writeFile(target, 'before')
  context.trackFileEdit = async () => symlink(target, path.join(sub, 'item'))
  assert.equal((await run({ cwd: 'sub', command })).errorCode, 'precondition_failed')
  assert.equal(await readFile(target, 'utf8'), 'before')
})

test('background dev server restart is per canonical directory, output stays under the project', async t => {
  const { sub, context, registry, run } = await setup(t)
  const start = async (cwd: string) => {
    const result = await run({ cwd, command: 'node -e "setTimeout(() => {}, 30000)" # npm run dev', run_in_background: true })
    const id = /Task ID: (bash_\d+)/.exec(result.content)?.[1]
    assert.ok(id, result.content)
    return () => registry.getTask(context.sessionId, id)
  }
  const a = await start('.')
  const b = await start('sub')
  assert.equal(a()?.status, 'running')
  assert.equal(b()?.status, 'running')
  const replacement = await start(sub)
  assert.equal(a()?.status, 'running')
  assert.equal(b()?.status, 'killed')
  assert.equal(replacement()?.status, 'running')
  assert.equal(path.dirname(replacement()!.outputPath!), getToolResultSpillDir(context.projectDir!, context.sessionId))
})

test('explicit cwd refuses ambiguous path traversal and conflicting history targets', async t => {
  const { cwd, sub, run } = await setup(t)
  await mkdir(path.join(sub, 'nested'))
  await symlink(path.join(sub, 'nested'), path.join(cwd, 'alias'), 'junction')
  assert.equal((await run({ cwd: 'alias/..', command: 'pwd' })).errorCode, 'permission_denied')
  assert.equal((await run({ cwd: 'sub', command: 'cd nested && echo test > item' })).errorCode, 'permission_denied')
  await writeFile(path.join(cwd, 'blocked'), 'source')
  assert.equal((await run({ cwd: '.', command: 'cp blocked sub' })).errorCode, 'permission_denied')
})
