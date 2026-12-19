import { validateToolInput } from '../../harness/toolValidation.js'
import { computerInputSchema } from './schema.js'

export function validateComputerInput(raw: unknown) {
  const result = validateToolInput(computerInputSchema, raw)
  for (const error of result.errors) {
    if (/(?:^|\.)(?:ref|rootRef)$/.test(error.path)) error.message = 'Use a snapshot-prefixed ref such as <snapshotId>:e18 from the latest get_state.'
  }
  return result
}
