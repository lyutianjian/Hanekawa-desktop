import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ModelPrices, parsePriceCatalog } from '../src/config/modelPricing.js'

const model = { model: 'gpt-test' }
const catalog = {
  openai: { models: { 'gpt-test': { cost: { input: 1, output: 4, cache_read: 0, cache_write: 2 } } } },
  other: { models: { 'gpt-test': { cost: { input: 3, output: 8 } } } },
}

test('catalog skips invalid and non-text rates without treating missing rates as free', () => {
  assert.deepEqual(parsePriceCatalog({ p: { models: {
    free: { cost: { input: 0, output: 0 } },
    missing: { cost: { input: 1 } },
    invalid: { cost: { input: -1, output: 2 } },
    video: { cost: { input: 1, output: 1 } },
    nontext: { modalities: { output: ['image'] }, cost: { input: 1, output: 1 } },
  } } }), [{ provider: 'p', id: 'free', cost: { input: 0, output: 0 } }])
})

test('startup sync, per-model selection, manual rates, offline fallback and restart', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prices-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'prices.json')
  let calls = 0
  const prices = new ModelPrices(file, async () => {
    if (++calls > 1) throw new Error('offline')
    return catalog
  })
  await Promise.all([prices.sync(), prices.sync()])
  await prices.sync()
  assert.equal(calls, 1)
  assert.equal(prices.price('m', model)?.cacheReadInputPerMillionTokens, 0)
  assert.equal(prices.price('m', { model: 'openai/gpt-test[1m]' })?.cacheWriteInputPerMillionTokens, 2)
  assert.equal(prices.price('m', { ...model, endpoint: 'other' })?.inputPerMillionTokens, 3)
  const selected = { ...model, pricingSource: 'other/gpt-test' }
  prices.validateSource(model, selected.pricingSource)
  assert.throws(() => prices.validateSource(model, 'missing'), /来源/)
  await prices.sync(true)
  assert.equal((await prices.report({ m: model })).error, 'offline')
  assert.equal(prices.price('m', selected)?.inputPerMillionTokens, 3)
  const pricing = { inputPerMillionTokens: 10, outputPerMillionTokens: 15 }
  assert.deepEqual(prices.price('m', { ...model, pricing }), pricing)
  await prices.setAuto(false)
  const restored = new ModelPrices(file)
  await restored.load()
  assert.equal((await restored.report({ m: model })).auto, false)
  assert.equal(restored.price('m', selected)?.inputPerMillionTokens, 3)
  assert.equal(restored.price('m', { ...model, pricing, pricingSource: 'off' }), undefined)
  const automatic = { ...model, pricing, pricingSource: 'auto' }
  assert.equal(restored.price('m', automatic)?.inputPerMillionTokens, 1)
  assert.deepEqual((await restored.report({ m: automatic })).rows[0]?.manualPrice, pricing)
})
