/**
 * Tool Search utilities for dynamically discovering deferred tools.
 *
 * When enabled, deferred tools (MCP and shouldDefer tools) are announced
 * incrementally for Responses and in a trailing catalog for other providers.
 * The model uses ToolSearch to discover their full schemas before calling them.
 *
 * Modes (controlled by HANEKAWA_TOOL_SEARCH env var):
 *   - 'always': defer MCP + shouldDefer tools (default)
 *   - 'auto':   defer only when deferred tool descriptions exceed threshold
 *   - 'off':    no deferral, all tools inline
 *
 * The auto:N form sets both the mode and the threshold percentage:
 *   - auto:0   -> always mode (threshold 0%, always defer)
 *   - auto:100 -> off mode (threshold 100%, never defer)
 *   - auto:N   -> auto mode with N% as the threshold
 *
 * Threshold priority for auto mode:
 *   1. N from auto:N (if present)
 *   2. HANEKAWA_TOOL_SEARCH_AUTO_PERCENT env var
 *   3. Default 10%
 */

import { deferredAnnouncement } from './responsesContext.js'
import { toolToAPISchema } from '../harness/toolApiSchema.js'
import type { Tool, ModelTool, ModelRequest, SessionRecord, ModelContextItem, ToolResultRecord, ContextToolResult } from '../harness/types.js'

/** Tool search mode. */
export type ToolSearchMode = 'always' | 'auto' | 'off'

/**
 * Percentage of context window at which to auto-enable tool search in auto mode.
 * Configurable via HANEKAWA_TOOL_SEARCH_AUTO_PERCENT env var, or inline as
 * HANEKAWA_TOOL_SEARCH=auto:N (where N takes priority).
 */
const DEFAULT_AUTO_PERCENTAGE = 10

/** Approximate chars per token for tool definitions. Used as fallback heuristic. */
const CHARS_PER_TOKEN = 2.5

/**
 * Parsed N value from HANEKAWA_TOOL_SEARCH=auto:N.
 * Cached on first parse; undefined if not in auto:N form or N is invalid.
 */
let cachedAutoN: number | undefined
let cachedAutoNInitialized = false

function parseAutoN(): number | undefined {
  if (!cachedAutoNInitialized) {
    cachedAutoNInitialized = true
    const value = process.env.HANEKAWA_TOOL_SEARCH
    if (value?.startsWith('auto:')) {
      const n = parseInt(value.slice(5), 10)
      if (!isNaN(n) && n >= 0 && n <= 100) {
        cachedAutoN = n
      }
    }
  }
  return cachedAutoN
}

/** Reset cached state, exposed for testing. */
export function resetToolSearchCache(): void {
  cachedAutoN = undefined
  cachedAutoNInitialized = false
}

/**
 * Determines the tool search mode from environment variables.
 *
 *   HANEKAWA_TOOL_SEARCH   Mode
 *   true / 1 / (unset)     always (default)
 *   auto / auto:N          auto
 *   false / 0              off
 *
 * For auto:N, N serves double duty:
 *   - Mode classification: 0 -> always, 100 -> off, else -> auto
 *   - Threshold percentage: N is used as the auto-threshold (priority over
 *     HANEKAWA_TOOL_SEARCH_AUTO_PERCENT)
 */
export function getToolSearchMode(): ToolSearchMode {
  const value = process.env.HANEKAWA_TOOL_SEARCH

  if (!value || value === 'true' || value === '1') return 'always'
  if (value === 'false' || value === '0') return 'off'

  if (value === 'auto') return 'auto'
  if (value.startsWith('auto:')) {
    const n = parseAutoN()
    if (n !== undefined) {
      return n === 0 ? 'always' : n === 100 ? 'off' : 'auto'
    }
    return 'auto'
  }

  return 'always'
}

/**
 * Check if a tool should be deferred (requires ToolSearch to load).
 *
 * A tool is deferred if:
 *   - It has shouldDefer: true, OR
 *   - It has isMcp: true
 *
 * A tool is NEVER deferred if:
 *   - It has alwaysLoad: true, OR
 *   - Its name is 'ToolSearch' (the search tool itself)
 */
export function isDeferredTool(tool: ModelTool): boolean {
  if (tool.alwaysLoad === true) return false
  if (tool.name === TOOL_SEARCH_TOOL_NAME) return false
  if (tool.isMcp === true) return true
  if (tool.shouldDefer === true) return true
  return false
}

/** The canonical name of the ToolSearch tool. */
export const TOOL_SEARCH_TOOL_NAME = 'ToolSearch'

/**
 * Check if tool search is enabled for the current configuration.
 * This is a synchronous check based on mode and tool counts.
 * For 'auto' mode, use isToolSearchEnabledWithThreshold() instead.
 */
export function isToolSearchEnabled(): boolean {
  const mode = getToolSearchMode()
  return mode === 'always' || mode === 'auto'
}

export function isExperimentalToolSearchBetaDisabled(): boolean {
  return process.env.HANEKAWA_DISABLE_EXPERIMENTAL_BETAS === '1'
    || process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === '1'
}

/**
 * Get the auto-threshold in tokens for a given context window size.
 * Returns 0 if auto mode is not active.
 */
export function getAutoThreshold(contextWindowSize: number): number {
  const mode = getToolSearchMode()
  if (mode !== 'auto') return 0

  const percent = getAutoPercentage() / 100
  return Math.floor(contextWindowSize * percent)
}

/**
 * Get the auto-threshold in characters (fallback heuristic).
 */
export function getAutoCharThreshold(contextWindowSize: number): number {
  return Math.floor(getAutoThreshold(contextWindowSize) * CHARS_PER_TOKEN)
}

/**
 * Calculate total description size in characters for a set of tools.
 * Used for the auto-threshold heuristic when token counting is unavailable.
 */
export function calculateToolDescriptionChars(tools: Tool[]): number {
  let total = 0
  for (const tool of tools) {
    total += tool.name.length
      + tool.description.length
      + JSON.stringify(toolToAPISchema(tool)).length
  }
  return total
}

export function isToolSearchToolAvailable(tools: readonly Tool[]): boolean {
  return tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME)
}

export interface ToolSearchState {
  enabled: boolean
  deferredTools: Tool[]
  allDeferredToolNames?: Set<string>
}

export interface ToolSearchInput {
  tools: Tool[]
  contextWindowSize: number
  providerSupportsToolSearch: boolean
}

export function resolveToolSearchState(input: ToolSearchInput): ToolSearchState {
  const deferredTools = input.tools.filter(isDeferredTool)
  const disabled: ToolSearchState = { enabled: false, deferredTools }
  if (deferredTools.length === 0) return disabled
  if (!input.providerSupportsToolSearch) return disabled
  if (!isToolSearchToolAvailable(input.tools)) return disabled

  const mode = getToolSearchMode()
  if (mode === 'off') return disabled
  if (mode === 'auto') {
    const threshold = getAutoCharThreshold(input.contextWindowSize)
    if (calculateToolDescriptionChars(deferredTools) < threshold) return disabled
  }

  return {
    enabled: true,
    deferredTools,
    allDeferredToolNames: new Set(deferredTools.map((tool) => tool.name)),
  }
}

function getAutoPercentage(): number {
  // Priority 1: inline N from HANEKAWA_TOOL_SEARCH=auto:N
  const fromAutoN = parseAutoN()
  if (fromAutoN !== undefined) return fromAutoN

  // Priority 2: standalone env var
  const value = process.env.HANEKAWA_TOOL_SEARCH_AUTO_PERCENT
  if (!value) return DEFAULT_AUTO_PERCENTAGE
  const parsed = parseInt(value, 10)
  if (isNaN(parsed)) return DEFAULT_AUTO_PERCENTAGE
  return Math.max(0, Math.min(100, parsed))
}

/** Only a successful ToolSearch result has this format. Never inspect arbitrary tool output. */
export function toolSearchMatches(content: string): string[] {
  try {
    const parsed: unknown = JSON.parse(content)
    if (parsed && typeof parsed === 'object' && 'matches' in parsed && Array.isArray(parsed.matches)) {
      return parsed.matches.filter((name): name is string => typeof name === 'string' && name.length > 0)
    }
  } catch {
    // A historical text-only or truncated result contains no structured matches.
  }
  return []
}

function referenceNames(result: ToolResultRecord | ContextToolResult): string[] {
  const block = result.apiResultBlock
  if (!result.ok || result.tool !== TOOL_SEARCH_TOOL_NAME) return []
  if (block?.type !== 'tool_result' || block.tool_use_id !== result.toolUseId || !Array.isArray(block.content)) return []
  return block.content.flatMap(item => item?.type === 'tool_reference' && typeof item.tool_name === 'string'
    ? [item.tool_name] : [])
}

/** An explicit empty list (e.g. late cancellation) overrides historical evidence. */
function confirmedMatches(result: ToolResultRecord | ContextToolResult, refs = referenceNames(result)): string[] {
  return Array.isArray(result.discoveredTools)
    ? result.discoveredTools
    : [...toolSearchMatches(result.content), ...refs]
}

/** Discovery survives history cuts, but only the latest compact boundary is authoritative. */
export function extractDiscoveredToolNames(records: readonly SessionRecord[]): Set<string> {
  const names = new Set<string>()
  // Preserve first discovery order so a later match only appends definitions.
  let start = Math.max(0, records.length - 1)
  while (start > 0 && records[start]!.type !== 'compact_boundary') start--
  for (let i = start; i < records.length; i++) {
    const record = records[i]!
    if (record.type === 'compact_boundary') {
      if (Array.isArray(record.preCompactDiscoveredTools)) {
        for (const name of record.preCompactDiscoveredTools) names.add(name)
      }
    } else if (record.type === 'tool_result') {
      if (record.ok && record.tool === TOOL_SEARCH_TOOL_NAME) {
        for (const name of confirmedMatches(record)) names.add(name)
      } else if ((record.ok || record.errorCode === 'invalid_input')
        && Array.isArray(record.discoveredTools) && record.discoveredTools.includes(record.tool)) {
        // Unknown calls can also be invalid_input. Only the runner can attest to a real dispatch.
        names.add(record.tool)
      }
    }
  }
  return names
}

function deferredCatalog(tools: Tool[]): string[] {
  return tools.map(tool => {
    // Only built-in, purpose-written hints. Never use MCP descriptions as instructions.
    const hint = !tool.isMcp && tool.searchHint?.replace(/\s+/g, ' ').trim().slice(0, 96)
    return hint ? `${tool.name}: ${hint}` : tool.name
  }).sort()
}

/**
 * Project history for the destination, without rewriting durable records. In
 * particular a legacy <functions> block is not authoritative. Only references
 * actually emitted here can mark their corresponding definition defer_loading.
 */
export function projectToolSearch(request: ModelRequest, native = false) {
  const declared = new Set(request.tools?.map(tool => tool.name))
  const deferLoadingNames = new Set<string>()
  const items: ModelContextItem[] = request.contextItems ?? request.messages.map(message => ({ kind: 'message', message }))
  const contextItems = items.map((item): ModelContextItem => {
    if (item.kind !== 'tool_result') return item
    if (item.tool !== TOOL_SEARCH_TOOL_NAME) {
      // A stale or misattributed block must never smuggle native references.
      const content = item.apiResultBlock?.content
      return Array.isArray(content) && content.some(block => block?.type === 'tool_reference')
        ? { ...item, apiResultBlock: undefined } : item
    }
    const refs = referenceNames(item)
    const names = [...new Set(confirmedMatches(item, refs))].filter(name => declared.has(name))
    const references = new Set(refs)
    const activeRefs = native && request.hasDeferredTools
      ? names.filter(name => references.has(name) && request.allDeferredToolNames?.has(name))
      : []
    for (const name of activeRefs) deferLoadingNames.add(name)
    const summary = item.ok ? JSON.stringify({ matches: names }) : item.content
    const content = activeRefs.length
      ? activeRefs.map(tool_name => ({ type: 'tool_reference' as const, tool_name }))
      : summary
    return { ...item, apiResultBlock: { type: 'tool_result', tool_use_id: item.toolUseId, content } }
  })
  if (request.hasDeferredTools && request.deferredAnnouncement) {
    contextItems.push({
      kind: 'message',
      message: { id: 'deferred-tools', role: 'user', content: request.deferredAnnouncement, createdAt: '', transient: true },
    })
  }
  return { contextItems, deferLoadingNames }
}

export function filterToolsForRequest(allTools: Tool[], discoveredToolNames: Set<string>): Tool[] {
  const stable = allTools.filter(tool => !isDeferredTool(tool))
  const deferred = new Map(allTools.filter(isDeferredTool).map(tool => [tool.name, tool]))
  for (const name of discoveredToolNames) {
    const tool = deferred.get(name)
    if (tool) stable.push(tool)
  }
  return stable
}

/**
 * Snapshot the live role/skill allowlist, never extend it from history. The full
 * catalog serves lookup; only declared tools and the list consume fixed budget.
 * Discovery remains meaningful even while the current model inlines all tools.
 */
export function selectRequestTools(input: ToolSearchInput, records: readonly SessionRecord[]) {
  const state = resolveToolSearchState(input)
  const catalog = state.enabled ? deferredCatalog(state.deferredTools) : []
  const history = extractDiscoveredToolNames(records)
  const allowed = new Set(state.deferredTools.map(tool => tool.name))
  const discovered = new Set([...history].filter(name => allowed.has(name)))
  return {
    enabled: state.enabled,
    discovered,
    declared: state.enabled
      ? filterToolsForRequest(input.tools, discovered)
      : input.tools.filter(tool => tool.name !== TOOL_SEARCH_TOOL_NAME),
    deferred: state.enabled ? state.deferredTools.filter(tool => !discovered.has(tool.name)) : [],
    allDeferredToolNames: state.allDeferredToolNames,
    catalog,
    announcement: deferredAnnouncement(catalog),
  }
}
