import type { ToolContext, ToolResult } from '../../harness/types.js'
import { computerObject } from '../../runtime/computerPresentation.js'
import type { ComputerResponse, ComputerScreenshot } from '../../runtime/protocol/computerHost.js'

interface CaptureReceipt {
  screenshot: ComputerScreenshot['sample'] & {
    historical: boolean
    attachedSizeInPixels?: { width: number; height: number }
  }
  imageIndex?: number
  attachmentError?: string
}

async function importCapture(capture: ComputerScreenshot, context: ToolContext) {
  try {
    if (!context.imageAttachments) return { ok: false, message: 'No attachment store available.' } as const
    return await context.imageAttachments.importImage(context.sessionId, capture.bytes, capture.name)
  } catch (error) {
    // This is a storage failure after native dispatch, never a lost driver.
    return { ok: false, message: error instanceof Error ? error.message : 'Attachment store unavailable.' } as const
  }
}

/** Host indices count captures, but tool indices count only attachments that
 * made it into the result. Keep native progress separate from that mapping. */
function attachToSteps(batch: Record<string, unknown> | undefined, receipts: CaptureReceipt[]) {
  if (!batch || !Array.isArray(batch.steps)) return batch
  const steps = batch.steps.map(entry => {
    const step = computerObject(entry)
    if (typeof step?.imageIndex !== 'number') return entry
    const { imageIndex, ...native } = step
    return { ...native, ...receipts[imageIndex - 1] }
  })
  return { ...batch, steps }
}

export function captureRevoked(response: ComputerResponse, context: ToolContext) {
  return !!(response.image || response.stepImages?.length) &&
    (context.abortSignal?.aborted || response.captureCurrent?.() === false)
}

export async function attachScreenshots(response: ComputerResponse, context: ToolContext) {
  const captures = [...response.stepImages ?? [], ...(response.image ? [response.image] : [])]
  const captions: string[] = []
  const images: NonNullable<ToolResult['images']> = []
  const receipts: CaptureReceipt[] = []
  const errors: string[] = []
  const start = performance.now()
  for (const capture of captures) {
    if (captureRevoked(response, context)) break
    const { sample } = capture
    const historical = 'step' in capture
    const screenshot = { ...sample, historical }
    const imported = await importCapture(capture, context)
    if (captureRevoked(response, context)) break
    if (!imported.ok) {
      const attachmentError = imported.message.replace(/\s+/g, ' ').trim().slice(0, 160) || 'Attachment store unavailable.'
      errors.push(`Capture ${receipts.length + 1} (${sample.windowId}): ${attachmentError}`)
      receipts.push({ screenshot, attachmentError })
      continue
    }
    const { ref, metadata: image, animated } = imported.value
    if (animated || (image.exifOrientation ?? 1) !== 1 ||
        image.originalWidth !== sample.imageSizeInPixels.width || image.originalHeight !== sample.imageSizeInPixels.height ||
        !Number.isSafeInteger(ref.width) || !Number.isSafeInteger(ref.height) || ref.width <= 0 || ref.height <= 0 ||
        ref.width !== image.sentWidth || ref.height !== image.sentHeight) {
      const attachmentError = 'Attachment geometry differs from the captured image.'
      errors.push(`Capture ${receipts.length + 1} (${sample.windowId}): ${attachmentError}`)
      receipts.push({ screenshot, attachmentError })
      continue
    }
    const imageIndex = images.push(ref)
    receipts.push({ imageIndex, screenshot: { ...screenshot, attachedSizeInPixels: { width: ref.width, height: ref.height } } })
    if (historical) {
      captions.push(`[Image ${imageIndex}: ${sample.windowId}, revision ${sample.revision}, ${ref.width}×${ref.height}. Historical observation only. Refresh this window before input.]`)
      continue
    }
    const { width, height } = sample.boundsInPoints
    // If a historical attachment failed, the entire result will be
    // unacknowledged. Even the last image is then observation-only.
    if (errors.length || !response.envelope.ok) {
      receipts.at(-1)!.screenshot.historical = true
      captions.push(`[Image ${imageIndex}: ${sample.windowId}, revision ${sample.revision}. Observation only. Refresh before input.]`)
    } else captions.push(`[Image ${imageIndex}: ${sample.windowId}, revision ${sample.revision}, ${ref.width}×${ref.height} attached pixels. From top left, click_at uses window-local points: x × ${width}/${ref.width}, y × ${height}/${ref.height}. No screen offset.]`)
  }
  if (captures.length && response.diagnostics) {
    response.diagnostics.stages.attachment_import = { count: captures.length, elapsedMs: Math.round(performance.now() - start) }
  }
  const data = computerObject(response.envelope.data)
  const batch = attachToSteps(computerObject(response.envelope.batch ?? data?.batch), receipts)
  return { images, suffix: captions.length ? '\n' + captions.join('\n') : '', batch,
    error: errors.length ? 'Cannot attach screenshot. ' + errors.join('; ') : undefined,
    attachedSizeInPixels: response.image ? receipts.at(-1)?.screenshot.attachedSizeInPixels : undefined }
}
