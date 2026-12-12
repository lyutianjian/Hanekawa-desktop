import { ComputerError } from './errors.js'

interface Turn {
  id?: string
  owner: 'agent' | 'user' | 'idle'
  agentTurn: boolean
  revision: number
  controller: AbortController
  /** Revokes approval waits without cancelling an in-flight helper receipt. */
  revoked: AbortController
}

export class ComputerOwnership {
  private readonly turns = new Map<string, Turn>()

  observeTurn(sessionId: string, turnId: string | undefined, agentTurn: boolean): Turn {
    let turn = this.turns.get(sessionId)
    if (!turn || (turnId !== undefined && turnId !== turn.id)) {
      turn?.controller.abort(new ComputerError('ABORTED', 'Desktop turn changed.'))
      turn = { id: turnId, owner: 'agent', agentTurn, revision: (turn?.revision ?? 0) + 1, controller: new AbortController(), revoked: new AbortController() }
      this.turns.set(sessionId, turn)
    } else if (turnId !== undefined && turn.owner === 'idle') {
      throw new ComputerError('ABORTED', 'Desktop turn already ended.')
    }
    return turn
  }
  driver(sessionId: string) { return this.turns.get(sessionId)?.owner ?? 'idle' }
  controlsDuringTurn(sessionId: string): boolean {
    const turn = this.turns.get(sessionId)
    return turn?.owner === 'agent' && turn.agentTurn
  }
  assertAllowed(sessionId: string, revision: number) {
    const turn = this.turns.get(sessionId)
    if (turn?.owner === 'user') throw new ComputerError('USER_TAKEOVER', 'User took over desktop control.')
    if (turn?.revision !== revision) throw new ComputerError('ABORTED', 'Desktop turn changed.')
  }
  markTakenOver(sessionId: string, interrupt = true) {
    const turn = this.turns.get(sessionId)
    if (!turn || turn.owner !== 'agent') return
    turn.owner = 'user'
    turn.revision++
    const reason = new ComputerError('USER_TAKEOVER', 'User took over desktop control.')
    turn.revoked.abort(reason)
    if (interrupt) turn.controller.abort(reason)
  }
  releaseTakeover(sessionId: string) {
    const turn = this.turns.get(sessionId)
    if (turn?.owner !== 'user') return
    turn.owner = 'agent'
    turn.revision++
    turn.controller = new AbortController()
    turn.revoked = new AbortController()
  }
  turnEnded(sessionId: string) {
    const turn = this.turns.get(sessionId)
    if (!turn) return
    turn.owner = 'idle'
    turn.revision++
    turn.controller.abort(new ComputerError('ABORTED', 'Desktop turn ended.'))
    turn.controller = new AbortController()
    turn.revoked = new AbortController()
  }
  forget(sessionId: string) {
    this.turns.get(sessionId)?.controller.abort(new ComputerError('SESSION_CLOSED', 'Desktop session closed.'))
    this.turns.delete(sessionId)
  }
}
