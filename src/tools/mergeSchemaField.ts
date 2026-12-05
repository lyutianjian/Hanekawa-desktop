import { z, type ZodTypeAny } from 'zod/v3'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { JsonSchema } from '../harness/toolValidation.js'

/** A field's JSON Schema without its description, which `mergeField` composes separately. */
function fieldJsonSchema(field: ZodTypeAny): JsonSchema {
  const inner = field instanceof z.ZodOptional ? (field.unwrap() as ZodTypeAny) : field
  const { $schema: _schema, description: _description, ...schema } = zodToJsonSchema(inner, { $refStrategy: 'none' }) as JsonSchema & { $schema?: string }
  return schema
}

/**
 * One published property from every branch that declares it. Identical
 * schemas pass through; differing ones keep their shared type (and the union
 * of their enums) and drop the constraints the union still enforces. A
 * description shared by every declaring branch is used once; otherwise each
 * distinct one is labelled with the operations it belongs to.
 */
export function mergeField(name: string, uses: Array<{ operation: string; field: ZodTypeAny }>): JsonSchema {
  const schemas = uses.map(({ field }) => fieldJsonSchema(field))
  let merged: JsonSchema = schemas[0]!
  if (schemas.some((schema) => JSON.stringify(schema) !== JSON.stringify(merged))) {
    const types = new Set(schemas.map((schema) => JSON.stringify(schema.type)))
    if (types.size !== 1) throw new Error(`Tool field "${name}" has conflicting types across operations`)
    merged = { type: merged.type }
    if (schemas.every((schema) => schema.enum)) merged.enum = [...new Set(schemas.flatMap((schema) => schema.enum!))]
    if (schemas.every((schema) => schema.items)) merged.items = schemas[0]!.items
  }

  const byDescription = new Map<string, string[]>()
  for (const { operation, field } of uses) {
    const description = field.description ?? ''
    byDescription.set(description, [...(byDescription.get(description) ?? []), operation])
  }
  const described = [...byDescription].filter(([description]) => description !== '')
  let description: string
  if (uses.length === 1) description = `${uses[0]!.operation} only: ${described[0]?.[0] ?? ''}`.trim()
  else if (byDescription.size === 1) description = described[0]?.[0] ?? ''
  else description = described.map(([text, operations]) => `${operations.join(', ')}: ${text}`).join(' ')
  return description === '' ? merged : { ...merged, description }
}
