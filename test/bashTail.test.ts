import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ApiKeyRedactor, redactApiKeyFields } from '../src/config/apiKeys.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import { BackgroundTaskRegistry } from '../src/services/backgroundTasks/registry.js'
import { createBashTool } from '../src/tools/BashTool/BashTool.js'
import { BashOutputTail, terminalTail } from '../src/tools/BashTool/outputTail.js'

test('timeout tail preserves split UTF-8, ordered streams and masks before bounding', () => {
  const tail = new BashOutputTail()
  const redactor = new ApiKeyRedactor()
  redactor.rememberSecrets(['sensitive-token'])
  const bytes = Buffer.from('一二三\nsensitive-\x1b[31mtoken\x1b[0m\n')
  for (const byte of bytes) tail.append('stdout', Buffer.from([byte]))
  tail.append('stderr', Buffer.from('middle\n{"api'))
  tail.append('stderr', Buffer.from('Key":"password"}\n'))
  tail.append('stdout', Buffer.from('last'))
  assert.equal(tail.preview(redactor.redact), '一二三\n[REDACTED]\nmiddle\n{"apiKey":"[REDACTED]"}\nlast')
  tail.append('stdout', Buffer.from('\n' + 'row\n'.repeat(40)))
  assert.equal(tail.preview().split('\n').length, 30)
  tail.append('stdout', Buffer.from('sensitive-token' + 'x'.repeat(1995)))
  assert.ok(tail.preview(redactor.redact).length <= 2000)
  assert.doesNotMatch(tail.preview(redactor.redact), /token/)
  tail.append('stdout', Buffer.from('{"apiKey":"' + 'x'.repeat(200_000) + 'password"}\nsafe'))
  assert.equal(tail.preview(), 'safe')
})

test('a real timeout retains a masked preview and one running task receiving later output', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'bash-timeout-'))
  const redactor = new ApiKeyRedactor()
  redactor.rememberSecrets(['secret-value'])
  const registry = new BackgroundTaskRegistry(undefined, redactor.redact)
  t.after(async () => {
    await registry.stopAll()
    await rm(cwd, { recursive: true, force: true })
  })
  const runner = new ToolRunner([createBashTool(registry)], new PermissionGate(async () => true, [], { cwd }),
    { onRecord: async () => {} }, {}, redactor.redact)
  const sessionId = path.basename(cwd)
  const command = 'node -e "console.log(\'secret-\\x1b[32mvalue\\x1b[0m\'); setTimeout(() => console.error(\'middle\'), 50); setTimeout(() => console.log(\'last\'), 100); setTimeout(() => console.log(\'after-handoff\'), 1400)"'
  const result = await runner.run({ id: 'one', name: 'Bash', input: { cwd: '.', command, timeout: 700 } },
    { cwd, sessionId, readFiles: new Set() })
  assert.ok(result.ok, result.content)
  assert.match(result.content, /Recent output:\n\[REDACTED\]\nmiddle\nlast/)
  assert.doesNotMatch(result.content, /secret-|after-handoff|\x1b/)
  const id = /Task ID: (bash_\d+)/.exec(result.content)?.[1]
  assert.ok(id)
  const task = registry.getTask(sessionId, id)
  assert.equal(task?.status, 'running')
  assert.ok(task?.outputPath && result.content.includes(task.outputPath))
  for (let i = 0; i < 150 && !registry.hasParentNotifications(sessionId); i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(registry.getTask(sessionId, id)?.status, 'completed')
  assert.match(await readFile(task.outputPath, 'utf8'), /after-handoff/)
  assert.doesNotMatch(registry.consumeParentNotifications(sessionId).join(''), /secret-value|\x1b/)
})

test('new output survives the foreground capture cap; an interrupted key does not', () => {
  const tail = new BashOutputTail()
  const chunk = Buffer.alloc(64 * 1024, 97)
  for (let i = 0; i < 260; i++) tail.append('stdout', chunk)
  tail.append('stdout', Buffer.from('\npost-limit marker\n'))
  assert.equal(tail.preview(), 'post-limit marker')
  const redactor = new ApiKeyRedactor()
  redactor.rememberSecrets(['configured-secret'])
  tail.append('stdout', Buffer.from('configured-'))
  tail.append('stderr', Buffer.from('log\n'))
  tail.append('stdout', Buffer.from('secret\n'))
  assert.equal(tail.preview(redactor.redact), '[REDACTED]')
})

test('multiline JSON values stay masked across stream changes and clipped key prefixes', () => {
  const field = '{"apiKey"\n :\n  "fixture-value"}\n'
  for (const split of [field.indexOf('\n') + 1, field.lastIndexOf(':') + 2]) {
    const tail = new BashOutputTail()
    tail.append('stdout', Buffer.from(field.slice(0, split)))
    tail.append('stderr', Buffer.from('progress\n'))
    tail.append('stdout', Buffer.from(field.slice(split)))
    assert.doesNotMatch(tail.preview(), /fixture-value/)
    const merged = field.slice(0, split) + 'progress\n' + field.slice(split)
    assert.doesNotMatch(terminalTail(merged, false, redactApiKeyFields, 30, 2000), /fixture-value/)
  }
  const clipped = new BashOutputTail()
  clipped.append('stdout', Buffer.from(' '.repeat(131073 - 6) + field.slice(0, 6)))
  clipped.append('stdout', Buffer.from(field.slice(6)))
  assert.doesNotMatch(clipped.preview(), /fixture-value/)
  assert.doesNotMatch(terminalTail(field.slice(4), true, redactApiKeyFields, 30, 2000), /fixture-value/)
})
