import { composerChipView } from './composer.js'
import { effortPickerView, modelPickerView, type SurfaceRow } from './surfaces.js'
import type { WireModelsResult, WireRuntimeSnapshot } from '../../../runtime/protocol/wire.js'

/**
 * The composer chip's own menu: model and effort as **one** control.
 *
 * The chip opens an effort slider and a second page of model choices.
 * The `#surface` pickers stay exactly as they were — `/model` and `/effort`
 * still open them, and this menu must not become a second answer to what the
 * options *are*.
 *
 * Which is why the rows come from `modelPickerView` / `effortPickerView`
 * verbatim, including their `disabled` / `disabledReason` (an effort level over
 * the model's ceiling) and their `SurfaceAction`. The action is a
 * `run-command` — `/model <key>`, `/effort <level>` — because the slash command
 * is what writes the choice back to config; see `model/surfaces.ts`.
 *
 * Pure and DOM-free: `dom/composerView.ts` turns this into nodes.
 */

export type RuntimeMenuKey = 'model' | 'effort'

export interface RuntimeMenuEntry {
  readonly key: RuntimeMenuKey
  /** The field's name, as the row reads it: 「模型」/「思考强度」. */
  readonly label: string
  /** Its current value, the same text the chip itself shows. */
  readonly value: string
  /** The picker's own title, so the two entry points cannot drift. */
  readonly title: string
  readonly rows: readonly SurfaceRow[]
}

export interface RuntimeMenuView {
  readonly entries: readonly RuntimeMenuEntry[]
  /** False until a runtime snapshot has arrived; the chip is inert until then. */
  readonly enabled: boolean
}

export function runtimeMenuView(input: {
  runtime: WireRuntimeSnapshot | undefined
  /**
   * Undefined when the model list could not be fetched. The menu still opens —
   * the effort half is answerable from the snapshot alone, and a row that lists
   * nothing says more than a chip that refuses to open.
   */
  models: WireModelsResult | undefined
}): RuntimeMenuView {
  const chip = composerChipView(input.runtime)
  const models = input.models ? modelPickerView(input.models, 'compact') : undefined
  const runtime = input.runtime?.status === 'ready' ? input.runtime : undefined
  const effort = effortPickerView({
    current: input.runtime?.effort ?? '',
    ...(runtime?.supportedEfforts ? { supportedEfforts: runtime.supportedEfforts } : {}),
  })

  return {
    enabled: chip.enabled,
    entries: [
      {
        key: 'model',
        label: '模型',
        value: chip.model,
        title: models?.title ?? '选择模型',
        rows: models?.rows ?? [],
      },
      {
        key: 'effort',
        label: '思考强度',
        value: chip.effort,
        title: effort.title,
        rows: effort.rows,
      },
    ],
  }
}
