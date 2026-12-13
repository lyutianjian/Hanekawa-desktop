import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { ComputerClient } from '../src/desktop/computer/client.js'

test('oversized combined PNG + AX yields a correlated bounded Swift reply and the same stdio client can continue',
  { skip: process.platform !== 'darwin' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'capture-output-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const exe = join(root, 'writer')
    const png = await sharp(randomBytes(2048 * 2048 * 3), { raw: { width: 2048, height: 2048, channels: 3 } }).png().toBuffer()
    assert.ok(png.length < 16_000_000 && png.length * 4 / 3 + 1500 * 960 * 6 > 24 * 1024 * 1024)
    await writeFile(join(root, 'noise.png'), png)
    await promisify(execFile)('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-module-cache-path', join(root, 'cache'),
      'native/computer/BridgeOutput.swift', 'test/fixtures/computer/CaptureOutputFixture.swift', '-o', exe], { timeout: 120_000 })
    const client = new ComputerClient(exe)
    try {
      await assert.rejects(client.request('observe_with_screenshot', {}, AbortSignal.timeout(5000)),
        { code: 'OUTPUT_BUDGET', delivery: 'not_delivered', message: /No snapshot or image published/ })
      assert.deepEqual(await client.request('check', {}, AbortSignal.timeout(2000)), { discarded: 1 })
      assert.equal(client.isBroken, false)
    } finally { await client.close() }
  })
