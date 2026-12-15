/**
 * A page, projected: scan → cache → encode → page.
 *
 * This is the assembly point, and it is deliberately Electron-free. It takes an
 * evaluator rather than a tab, so the whole pipeline — the options a request
 * turns into, the rows a scan turns into, the pages a cursor walks — is testable
 * against a stub that returns a canned scan result.
 *
 * The rendering is done once, at scan time, and the *lines* are what the cache
 * holds. Paging is then pure string arithmetic over an immutable reading of one
 * document: a second page can never be a second scan, because a second scan
 * would be a different page than the first half described.
 */

import { randomUUID } from 'node:crypto'

import type { BrowserElementsRequest, BrowserSnapshot, BrowserSnapshotRead, BrowserTextRequest } from '../../runtime/protocol/browserHost.js'
import { BrowserHostError } from './errors.js'
import { clampMaxChars, elementsHeader, paginateLines, renderElementRow, renderTextBlock, textHeader } from './encode.js'
import type { ElementScanOptions, ElementScanResult, TextScanOptions, TextScanResult } from './inject/bundle.js'
import { elementsScript, textScript, unwrap } from './inject/bundle.js'
import {
  DEFAULT_LIMIT,
  FIELD_MAX_NAME,
  FIELD_MAX_TEXT,
  INTERACTIVE_SELECTOR,
  MAX_CHARS_ELEMENTS,
  MAX_CHARS_TEXT,
  SCAN_BUDGET_MS,
  SCAN_MAX_NODES,
  SCAN_MAX_RESULTS,
  SENSITIVE_AUTOCOMPLETE,
} from './limits.js'
import { SnapshotCache, type Snapshot, type SnapshotOwner } from './snapshotCache.js'

export type PageEvaluator = (script: string) => Promise<unknown>

function commonOptions(request: BrowserTextRequest, defaultLimit = SCAN_MAX_RESULTS) {
  return {
    scope: request.scope,
    visibleOnly: request.visibleOnly ?? true,
    limit: clampLimit(request.limit, defaultLimit),
  }
}

function elementOptions(request: BrowserElementsRequest) {
  return {
    ...commonOptions(request, DEFAULT_LIMIT),
    role: request.role?.toLowerCase(),
    text: request.text?.toLowerCase(),
    interactiveOnly: request.interactiveOnly ?? true,
    includeBounds: request.includeBounds ?? false,
  }
}

function checkContinuation(snapshot: Snapshot, request: BrowserSnapshotRead): void {
  if (request.kind !== snapshot.kind) {
    throw new BrowserHostError(
      'INVALID_REQUEST',
      `This cursor belongs to page.${snapshot.kind}.snapshot. Use that operation or drop "cursor" and scan again.`,
    )
  }

  // Omitted fields inherit the original scan. Compare only explicit choices,
  // using the same defaults and normalization as the first page.
  const supplied: BrowserElementsRequest = request
  const effective: Snapshot['options'] = request.kind === 'elements'
    ? elementOptions(request)
    : commonOptions(request)
  const keys = Object.keys(effective) as (keyof Snapshot['options'])[]
  const changed = keys.filter(key => supplied[key] !== undefined && effective[key] !== snapshot.options[key])
  if (changed.length === 0) return

  const fields = changed.map(key => `"${key}"`).join(', ')
  throw new BrowserHostError(
    'INVALID_REQUEST',
    `page.${request.kind}.snapshot: conflicting snapshot settings: ${fields}. ` +
    'To change them, drop "cursor" and scan again. To continue, pass only tabId, cursor and optional maxChars.',
  )
}

export class BrowserProjection {
  constructor(private readonly cache = new SnapshotCache()) {}

  async elements(owner: SnapshotOwner, evaluate: PageEvaluator, request: BrowserElementsRequest): Promise<BrowserSnapshot> {
    const { limit, ...filters } = elementOptions(request)
    const options: ElementScanOptions = {
      ...filters,
      snapshotId: randomUUID(),
      // `limit` is a page size, not a scan bound: a scan cut at it would claim
      // the page was not read to the end, and the rows past it could never be
      // paged to. Only the hard cap truncates.
      maxResults: SCAN_MAX_RESULTS,
      maxNodes: SCAN_MAX_NODES,
      budgetMs: SCAN_BUDGET_MS,
      nameMax: FIELD_MAX_NAME,
      textMax: FIELD_MAX_TEXT,
      sensitiveWords: SENSITIVE_AUTOCOMPLETE,
      interactiveSelector: INTERACTIVE_SELECTOR,
    }
    const { includeBounds } = filters
    const scan = unwrap<ElementScanResult>(await evaluate(elementsScript(options)))
    const head = { url: scan.url, title: scan.title, scanTruncated: scan.truncated }
    const lines = scan.rows.map((row) => renderElementRow(row, includeBounds))
    const header = elementsHeader(head, lines.length, includeBounds)
    return this.store(owner, {
      kind: 'elements', header, lines, scanTruncated: scan.truncated,
      options: { ...filters, limit },
    }, request.maxChars)
  }

  async text(owner: SnapshotOwner, evaluate: PageEvaluator, request: BrowserTextRequest): Promise<BrowserSnapshot> {
    const { limit, ...filters } = commonOptions(request)
    const options: TextScanOptions = {
      ...filters,
      maxResults: SCAN_MAX_RESULTS,
      maxNodes: SCAN_MAX_NODES,
      budgetMs: SCAN_BUDGET_MS,
      segmentMax: FIELD_MAX_TEXT,
      sensitiveWords: SENSITIVE_AUTOCOMPLETE,
    }

    const scan = unwrap<TextScanResult>(await evaluate(textScript(options)))
    const head = { url: scan.url, title: scan.title, scanTruncated: scan.truncated }
    const lines = scan.blocks.map(renderTextBlock)
    return this.store(owner, {
      kind: 'text', header: textHeader(head, lines.length), lines, scanTruncated: scan.truncated,
      options: { ...filters, limit },
    }, request.maxChars)
  }

  /**
   * The next page of a snapshot already taken. No round trip to the page, and no
   * way to reach a document other than the one the cursor was issued against —
   * the owner triple is re-checked here, not at issue time.
   */
  read(owner: SnapshotOwner, request: BrowserSnapshotRead): BrowserSnapshot {
    const { snapshotId, snapshot, offset } = this.cache.read(owner, request.cursor)
    checkContinuation(snapshot, request)
    return page(snapshotId, snapshot, offset, request.maxChars)
  }

  dropTab(tabId: string): void {
    this.cache.dropTab(tabId)
  }

  private store(owner: SnapshotOwner, snapshot: Snapshot, maxChars?: number): BrowserSnapshot {
    const snapshotId = this.cache.put(owner, snapshot)
    return page(snapshotId, snapshot, 0, maxChars)
  }
}

function page(snapshotId: string, snapshot: Snapshot, offset: number, maxChars?: number): BrowserSnapshot {
  const { kind, header, lines, options, scanTruncated } = snapshot
  const budget = clampMaxChars(maxChars, kind === 'text' ? MAX_CHARS_TEXT : MAX_CHARS_ELEMENTS)
  const slice = paginateLines(header, lines, offset, budget, next => `${snapshotId}:${next}`, options.limit)
  const result: BrowserSnapshot = { text: slice.text, snapshotId, scanTruncated, total: lines.length }
  if (slice.nextOffset !== undefined) result.cursor = `${snapshotId}:${slice.nextOffset}`
  return result
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback
  return Math.min(SCAN_MAX_RESULTS, Math.max(1, Math.floor(limit)))
}
