import type { SessionController } from '../sessionController.js'
import type { TaskRun } from '../protocol/scheduledTasks.js'

/** submit resolves on provider failures too. The controller's terminal event is authoritative. */
export async function submitTask(
  controller: Pick<SessionController, 'submit' | 'onEvent'>,
  instructions: string,
): Promise<Exclude<TaskRun['status'], 'running'>> {
  let status: Exclude<TaskRun['status'], 'running'> = 'interrupted'
  const unsubscribe = controller.onEvent(event => {
    if (event.type !== 'turn-end') return
    status = event.aborted ? 'interrupted' : event.failed ? 'failed' : 'completed'
  })
  try {
    await controller.submit({ text: instructions })
    return status
  } finally {
    unsubscribe()
  }
}
