export { TOOL_SEARCH_TOOL_NAME } from './constants.js'

export { isDeferredTool } from '../../utils/toolSearch.js'

export function getPrompt(): string {
  return `Discover tools listed in <available-deferred-tools>. Search returns matching names. Use the definitions supplied with the next request for exact arguments; if nothing matches, try other keywords.

Query forms:
- "select:Read,Edit,Grep" - fetch these exact tools by name
- "notebook jupyter" - keyword search, up to max_results best matches
- "+slack send" - require "slack" in the name, rank by remaining terms`
}
