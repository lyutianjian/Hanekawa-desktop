import type { ImageAttachmentRef, ImageInputErrorReason } from '../media/types.js'
import type { SessionRecord } from './types.js'
import { orientedDimensions } from '../tools/imageFile.js'

/** Facts about a stored attachment the request path needs for honest placeholders. */
export interface AttachmentFacts {
  originalWidth: number
  originalHeight: number
  exifOrientation?: number
  localPath: string
}

/**
 * Resolves a ref's stored facts without loading image bytes. `ok: false`
 * covers an unregistered ref and cached files that are gone; the caller turns
 * that into a file-missing placeholder (history) or a blocked submission
 * (current input). Structurally satisfied by an adapter over
 * `ImageAttachmentService`.
 */
export interface AttachmentFactsResolver {
  resolveAttachmentFacts(
    ref: ImageAttachmentRef,
  ): Promise<{ ok: true; facts: AttachmentFacts } | { ok: false }>
}

export type TurnImageBlockReason = Extract<
  ImageInputErrorReason,
  'model-not-capable' | 'file-missing' | 'too-many-images' | 'image-too-large' | 'request-too-large'
>

/** A submission or request was stopped because its images cannot be sent. */
export class TurnImageBlockError extends Error {
  readonly imageInputBlock: TurnImageBlockReason
  readonly images: ImageAttachmentRef[]

  constructor(reason: TurnImageBlockReason, images: ImageAttachmentRef[], message: string) {
    super(message)
    this.name = 'TurnImageBlockError'
    this.imageInputBlock = reason
    this.images = images
  }
}

/** Blocks a submission whose current-input files are gone (design §11.1). */
export async function assertCurrentImagesAvailable(
  newImages: readonly ImageAttachmentRef[] | undefined,
  resolveAttachmentFacts: AttachmentFactsResolver | undefined,
): Promise<void> {
  if (!newImages || newImages.length === 0) return
  if (!resolveAttachmentFacts) return
  const missing: ImageAttachmentRef[] = []
  for (const ref of newImages) {
    const resolved = await resolveAttachmentFacts.resolveAttachmentFacts(ref)
    if (!resolved.ok) missing.push(ref)
  }
  if (missing.length === 0) return
  throw new TurnImageBlockError(
    'file-missing',
    missing,
    `${missing.length} attached image${missing.length === 1 ? ' is' : 's are'} no longer available in this session's attachment store `
      + `(${missing.map((ref) => ref.name).join(', ')}). Nothing was sent or recorded; re-attach the image${missing.length === 1 ? '' : 's'} and resend.`,
  )
}

/**
 * Whether a record belongs to the run in flight — by message ID or turn ID,
 * never by array position. The identity rule behind every current/historical
 * image decision; the media-count cap (`mediaStrip.ts`) shares it so "new" and
 * "protected" cannot mean different things in the two checks.
 */
export function recordIsCurrentTurn(
  record: Pick<SessionRecord, 'id'> & { turnId?: string },
  currentTurnId: string,
  currentUserMessageId?: string,
): boolean {
  if (currentUserMessageId !== undefined && record.id === currentUserMessageId) return true
  return record.turnId === currentTurnId
}

/** Records that can carry request-visible images (the kinds the context builder sends). */
function imageBearingRecords(records: readonly SessionRecord[]): Array<SessionRecord & { images: ImageAttachmentRef[] }> {
  const result: Array<SessionRecord & { images: ImageAttachmentRef[] }> = []
  for (const record of records) {
    if (record.type !== 'message' && record.type !== 'tool_result') continue
    if (!record.images || record.images.length === 0) continue
    result.push(record as SessionRecord & { images: ImageAttachmentRef[] })
  }
  return result
}

/**
 * The text stand-in an image gets when a *text-only projection* replaces it:
 * compaction summaries and history cleanup
 * (design §11.3). Facts are optional — the summary path resolves them so the
 * placeholder can name the cache location, the synchronous cleanup sites have
 * only the ref. It states what the image was and refuses to stand in for what
 * it showed: a summarizer must not invent contents it never saw.
 */
export function formatSummaryImagePlaceholder(ref: ImageAttachmentRef, facts?: AttachmentFacts): string {
  const original = facts
    ? (() => {
        const oriented = orientedDimensions(facts.exifOrientation, facts.originalWidth, facts.originalHeight)
        return `, original ${oriented.width}x${oriented.height}`
      })()
    : ''
  const where = facts
    ? `cached at ${facts.localPath}`
    : `cached in this session's attachment store (attachment ${ref.id})`
  return `[Image attachment omitted from this text-only projection:\n`
    + `${ref.name}, sent ${ref.width}x${ref.height}${original}, ${where}.\n`
    + `The pixels are not present here; do not describe or infer what the image shows.]`
}

/**
 * Replaces a record's images with the shared text placeholder and *removes*
 * the `images` field, optionally swapping in new text at the same time.
 *
 * Every summarization and history-cleanup site goes through this one function
 * (design §11.3): clearing or truncating `content` while leaving `images` in
 * place would keep uploading the pixels the cleanup was meant to reclaim.
 * Records without images are returned untouched (same reference) unless the
 * caller passes replacement text.
 */
export function projectRecordImagesToText<T extends SessionRecord>(
  record: T,
  options: { content?: string; facts?: ReadonlyMap<string, AttachmentFacts> } = {},
): T {
  const images = (record as { images?: ImageAttachmentRef[] }).images
  const hasImages = images !== undefined && images.length > 0
  if (!hasImages) {
    return options.content === undefined ? record : { ...record, content: options.content }
  }
  const { images: _dropped, ...rest } = record as T & { images?: ImageAttachmentRef[]; content: string }
  const baseContent = options.content ?? rest.content
  const blocks = images.map((ref) => formatSummaryImagePlaceholder(ref, options.facts?.get(ref.id)))
  return { ...rest, content: appendPlaceholderBlocks(baseContent, blocks) } as unknown as T
}

/** {@link projectRecordImagesToText} over a record list; image-free lists pass through. */
export function projectRecordsImagesToText(
  records: readonly SessionRecord[],
  facts?: ReadonlyMap<string, AttachmentFacts>,
): SessionRecord[] {
  return records.map((record) => projectRecordImagesToText(record, facts ? { facts } : {}))
}

/**
 * Resolves the facts behind every image in `records`, so a text-only
 * projection can name each cache location. Unresolvable refs are simply absent
 * from the map — the placeholder falls back to naming the attachment ID rather
 * than failing a summary over a missing file.
 */
export async function resolveAttachmentFactsForRecords(
  records: readonly SessionRecord[],
  resolver: AttachmentFactsResolver | undefined,
): Promise<Map<string, AttachmentFacts> | undefined> {
  if (!resolver) return undefined
  const refs = collectImageRefsInRecords(records)
  if (refs.length === 0) return undefined
  const facts = new Map<string, AttachmentFacts>()
  for (const ref of refs) {
    try {
      const resolved = await resolver.resolveAttachmentFacts(ref)
      if (resolved.ok) facts.set(ref.id, resolved.facts)
    } catch {
      // A store read that fails degrades this one placeholder, never the summary.
    }
  }
  return facts
}

/** Distinct image refs a record list carries, oldest first (design §9.1). */
function collectImageRefsInRecords(records: readonly SessionRecord[]): ImageAttachmentRef[] {
  const seen = new Set<string>()
  const refs: ImageAttachmentRef[] = []
  for (const record of imageBearingRecords(records)) {
    for (const ref of record.images) {
      if (seen.has(ref.id)) continue
      seen.add(ref.id)
      refs.push(ref)
    }
  }
  return refs
}

/** Appends placeholder blocks after existing text; empty text keeps just them. */
export function appendPlaceholderBlocks(content: string, blocks: readonly string[]): string {
  const addition = blocks.join('\n\n')
  return content.trim().length === 0 ? addition : `${content}\n\n${addition}`
}

/** History whose cached files are gone keeps its slot with an explicit missing notice. */
export function formatMissingHistoricalImagePlaceholder(ref: ImageAttachmentRef): string {
  return `[Historical image missing: ${ref.name} (attachment ${ref.id}). `
    + `The cached files are gone, so the pixels are not present in this request.]`
}
