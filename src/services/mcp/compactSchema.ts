import type { JsonSchema } from '../../harness/toolValidation.js'

type Node = Record<string, unknown>
const thresholdBytes = 5_000
const maxExampleBytes = 1_024
const dialects = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft-07/schema#',
])
const tables = ['$defs', 'definitions']
const maps = new Set(['properties', 'patternProperties', 'dependentSchemas'])
const lists = new Set(['allOf', 'oneOf', 'anyOf', 'prefixItems'])
const single = new Set([
  'items', 'additionalItems', 'contains', 'additionalProperties', 'propertyNames',
  'not', 'if', 'then', 'else', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema',
])
// Never descend into literal data (including objects in const, enum and default).
const literals = new Set([
  'type', 'title', 'description', 'examples', 'default', 'const', 'enum', '$comment',
  'required', 'dependentRequired', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'minLength', 'maxLength', 'pattern', 'format', 'minItems', 'maxItems',
  'uniqueItems', 'minContains', 'maxContains', 'minProperties', 'maxProperties',
  'deprecated', 'readOnly', 'writeOnly', 'contentEncoding', 'contentMediaType', 'mcp_readonly_hint',
])

function isNode(value: unknown): value is Node {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Accept only direct root-table pointers. Unknown vocabularies, resource IDs,
// anchors and nested tables need a real resolver, so decline the entire rewrite.
function inspect(value: unknown, root: Node, nodes: Node[]): string[] | undefined {
  const refs: string[] = []
  const pending = [value]
  while (pending.length) {
    const node = pending.pop()
    if (typeof node === 'boolean') continue
    if (!isNode(node)) return
    nodes.push(node)
    for (const [key, child] of Object.entries(node)) {
      if (literals.has(key) || (node === root && tables.includes(key))) continue
      if (key === '$schema' && node === root && typeof child === 'string' && dialects.has(child)) continue
      if (key === '$ref') {
        if (child === '#') continue
        if (typeof child !== 'string' || !/^#\/(?:\$defs|definitions)\/[A-Za-z0-9_.-]+$/.test(child)) return
        refs.push(child)
      } else if (maps.has(key) && isNode(child)) {
        for (const schema of Object.values(child)) pending.push(schema)
      } else if ((lists.has(key) || key === 'items') && Array.isArray(child)) {
        for (const schema of child) pending.push(schema)
      } else if (single.has(key)) {
        pending.push(child)
      } else {
        return
      }
    }
  }
  return refs
}

function pruneDefinitions(root: Node, nodes: Node[]): boolean {
  const roots = inspect(root, root, nodes)
  if (!roots) return false
  const edges = new Map<string, string[]>()
  for (const table of tables) {
    if (!Object.hasOwn(root, table)) continue
    const definitions = root[table]
    if (!isNode(definitions)) return false
    for (const [name, schema] of Object.entries(definitions)) {
      const refs = inspect(schema, root, nodes)
      if (!refs) return false
      edges.set(`#/${table}/${name}`, refs)
    }
  }

  for (const refs of edges.values()) {
    if (refs.some(ref => !edges.has(ref))) return false
  }

  // A Set iterator also visits newly added references, once even in cycles.
  const reachable = new Set(roots)
  for (const ref of reachable) {
    const children = edges.get(ref)
    if (!children) return false
    for (const child of children) reachable.add(child)
  }
  for (const table of tables) {
    const definitions = root[table]
    if (!isNode(definitions)) continue
    for (const name of Object.keys(definitions)) {
      if (!reachable.has(`#/${table}/${name}`)) delete definitions[name]
    }
  }
  return true
}

function trimAnnotations(node: Node): void {
  if (typeof node.description === 'string') {
    const paragraphs = node.description.split('\n\n')
    if (paragraphs.every(text => text === paragraphs[0])) node.description = paragraphs[0]
    if (node.title === node.description) delete node.title
  }
  if (Array.isArray(node.examples) && Buffer.byteLength(JSON.stringify(node.examples)) > maxExampleBytes) {
    const example = node.examples.find(item => Buffer.byteLength(JSON.stringify(item)) <= maxExampleBytes)
    if (example === undefined) delete node.examples
    else node.examples = [example]
  }
}

/** One best-effort pass at registration; the original remains the validation contract. */
export function compactMcpSchema(schema: JsonSchema): JsonSchema {
  try {
    const original = JSON.stringify(schema)
    const bytes = Buffer.byteLength(original)
    if (bytes <= thresholdBytes) return schema
    const copy: Node = JSON.parse(original)
    const nodes: Node[] = []
    if (!pruneDefinitions(copy, nodes)) return schema
    if (Buffer.byteLength(JSON.stringify(copy)) <= thresholdBytes) return copy
    nodes.forEach(trimAnnotations)
    return Buffer.byteLength(JSON.stringify(copy)) < bytes ? copy : schema
  } catch {
    // An unserializable server schema must not break registration of other tools.
    return schema
  }
}
