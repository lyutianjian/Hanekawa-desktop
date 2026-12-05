import { ComputerError } from './errors.js'

interface Turn {
  id?: string
  owner: 'agent' | 'user' | 'idle'
  revision: number
  controller: AbortController
}

export class ComputerOwnership {
  private readonly turns = new Map<string, Turn>()

  observeTurn(sessionId: string, turnId?: string): Turn {
    let turn = this.turns.get(sessionId)
    if (!turn || (turnId !== undefined && turnId !== turn.id)) {
      turn?.controller.abort(new ComputerError('ABORTED', 'Desktop turn changed.'))
      turn = { id: turnId, owner: 'agent', revision: (turn?.revision ?? 0) + 1, controller: new AbortController() }
      this.turns.set(sessionId, turn)
    } else if (turnId !== undefined && turn.owner === 'idle') {
      throw new ComputerError('ABORTED', 'Desktop turn already ended.')
    }
    return turn
  }
  driver(sessionId: string) { return this.turns.get(sessionId)?.owner ?? 'idle' }
  assertAllowed(sessionId: string, revision: number) {
    const turn = this.turns.get(sessionId)
    if (turn?.owner === 'user') throw new ComputerError('USER_TAKEOVER', 'User took over desktop control.')
    if (turn?.revision !== revision) throw new ComputerError('ABORTED', 'Desktop turn changed.')
  }
  markTakenOver(sessionId: string) {
    const turn = this.turns.get(sessionId)
    if (!turn || turn.owner !== 'agent') return
    turn.owner = 'user'
    turn.revision++
    turn.controller.abort(new ComputerError('USER_TAKEOVER', 'User took over desktop control.'))
  }
  releaseTakeover(sessionId: string) {
    const turn = this.turns.get(sessionId)
    if (turn?.owner !== 'user') return
    turn.owner = 'agent'
    turn.revision++
    turn.controller = new AbortController()
  }
  turnEnded(sessionId: string) {
    const turn = this.turns.get(sessionId)
    if (!turn) return
    turn.owner = 'idle'
    turn.revision++
    turn.controller.abort(new ComputerError('ABORTED', 'Desktop turn ended.'))
    turn.controller = new AbortController()
  }
  forget(sessionId: string) {
    this.turns.get(sessionId)?.controller.abort(new ComputerError('SESSION_CLOSED', 'Desktop session closed.'))
    this.turns.delete(sessionId)
  }
}
