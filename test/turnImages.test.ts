import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertCurrentImagesAvailable,
  formatSummaryImagePlaceholder,
  projectRecordImagesToText,
  resolveAttachmentFactsForRecords,
  TurnImageBlockError,
  type AttachmentFactsResolver,
} from '../src/harness/turnImages.js'
import { makeImageAttachmentRef } from './helpers/imageFixtures.js'
import type { ImageAttachmentRef } from '../src/media/types.js'
import type { SessionRecord } from '../src/harness/types.js'

function userMessageWithImages(id: string, turnId: string | undefined, content: string, images: ImageAttachmentRef[]): SessionRecord {
  return {
    type: 'message',
    id,
    role: 'user',
    content,
    createdAt: '2026-09-08T00:00:00.000Z',
    ...(turnId !== undefined ? { turnId } : {}),
    ...(images.length > 0 ? { images } : {}),
  }
}

function toolResultWithImages(id: string, turnId: string, images: ImageAttachmentRef[]): SessionRecord {
  return {
    type: 'tool_result',
    id,
    toolUseId: `${id}-call`,
    tool: 'Read',
    ok: true,
    content: 'image read',
    createdAt: '2026-09-08T00:00:01.000Z',
    turnId,
    ...(images.length > 0 ? { images } : {}),
  }
}

const factsResolver = (missing: string[] = []): AttachmentFactsResolver => ({
  resolveAttachmentFacts: async (ref) => {
    if (missing.includes(ref.id)) return { ok: false }
    return {
      ok: true,
      facts: {
        originalWidth: 64,
        originalHeight: 48,
        exifOrientation: 6,
        localPath: `/cache/${ref.id}/original.png`,
      },
    }
  },
})

test('assertCurrentImagesAvailable blocks when the store says a current image is gone', async () => {
  const kept = makeImageAttachmentRef({ id: 'img-kept' })
  const gone = makeImageAttachmentRef({ id: 'img-gone', name: 'gone.png' })
  await assertCurrentImagesAvailable([kept], factsResolver(['img-gone']))
  await assert.rejects(
    assertCurrentImagesAvailable([kept, gone], factsResolver(['img-gone'])),
    (error: unknown) => {
      assert.ok(error instanceof TurnImageBlockError)
      assert.equal(error.imageInputBlock, 'file-missing')
      assert.deepEqual(error.images, [gone])
      assert.match(error.message, /gone\.png/)
      return true
    },
  )
})

test('assertCurrentImagesAvailable is a no-op without a resolver', async () => {
  const ref = makeImageAttachmentRef()
  await assertCurrentImagesAvailable([ref], undefined)
})

test('the summary placeholder names the attachment, its size and its cache location', () => {
  const ref = makeImageAttachmentRef({ id: 'img-x', name: 'screenshot.png', width: 800, height: 600 })
  const withFacts = formatSummaryImagePlaceholder(ref, {
    originalWidth: 3840,
    originalHeight: 2160,
    localPath: '/cache/img-x/original.png',
  })
  assert.match(withFacts, /screenshot\.png, sent 800x600, original 3840x2160, cached at \/cache\/img-x\/original\.png\./)
  // No resolver: the attachment ID stands in for the path, never a guess at one.
  const withoutFacts = formatSummaryImagePlaceholder(ref)
  assert.match(withoutFacts, /screenshot\.png, sent 800x600, cached in this session's attachment store \(attachment img-x\)\./)
  assert.doesNotMatch(withoutFacts, /cached at/)
  for (const text of [withFacts, withoutFacts]) {
    assert.match(text, /do not describe or infer what the image shows/)
  }
})

test('the summary placeholder applies EXIF orientation to the original dimensions', () => {
  const text = formatSummaryImagePlaceholder(makeImageAttachmentRef(), {
    originalWidth: 64,
    originalHeight: 48,
    exifOrientation: 6,
    localPath: '/cache/o.png',
  })
  assert.match(text, /original 48x64/)
})

test('projectRecordImagesToText drops the images and appends one placeholder per ref', () => {
  const record = toolResultWithImages('res-1', 'turn-1', [
    makeImageAttachmentRef({ id: 'img-a', name: 'a.png' }),
    makeImageAttachmentRef({ id: 'img-b', name: 'b.png' }),
  ])
  const projected = projectRecordImagesToText(record)
  assert.equal((projected as { images?: unknown }).images, undefined)
  assert.equal('images' in projected, false)
  assert.ok(projected.type === 'tool_result')
  assert.match(projected.content, /^image read\n\n\[Image attachment omitted[\s\S]*a\.png[\s\S]*\n\n\[Image attachment omitted[\s\S]*b\.png/)
  // A pure projection: the input record keeps its refs for the next request.
  assert.equal((record as { images?: unknown[] }).images?.length, 2)
})

test('projectRecordImagesToText replaces content and still drops images', () => {
  const record = toolResultWithImages('res-1', 'turn-1', [makeImageAttachmentRef({ name: 'a.png' })])
  const projected = projectRecordImagesToText(record, { content: '[cleared]' })
  assert.ok(projected.type === 'tool_result')
  assert.match(projected.content, /^\[cleared\]\n\n\[Image attachment omitted/)
  assert.doesNotMatch(projected.content, /image read/)
  assert.equal('images' in projected, false)
})

test('projectRecordImagesToText leaves image-free records alone unless text is replaced', () => {
  const record = userMessageWithImages('u1', 'turn-1', 'hello', [])
  assert.equal(projectRecordImagesToText(record), record)
  const replaced = projectRecordImagesToText(record, { content: 'cleared' })
  assert.ok(replaced.type === 'message')
  assert.equal(replaced.content, 'cleared')
})

test('resolveAttachmentFactsForRecords maps resolvable refs and skips the rest', async () => {
  const records = [
    userMessageWithImages('u1', 'turn-1', 'look', [makeImageAttachmentRef({ id: 'img-a' })]),
    toolResultWithImages('res-1', 'turn-1', [makeImageAttachmentRef({ id: 'img-gone' })]),
  ]
  assert.equal(await resolveAttachmentFactsForRecords(records, undefined), undefined)
  const facts = await resolveAttachmentFactsForRecords(records, factsResolver(['img-gone']))
  assert.equal(facts?.size, 1)
  assert.equal(facts?.get('img-a')?.localPath, '/cache/img-a/original.png')
  // A store that throws degrades the placeholder, never the summary.
  const throwing = await resolveAttachmentFactsForRecords(records, {
    resolveAttachmentFacts: async () => { throw new Error('store offline') },
  })
  assert.equal(throwing?.size, 0)
})
