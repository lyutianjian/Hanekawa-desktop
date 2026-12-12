export interface WorkActivity {
  readonly level?: 'app-suspension' | 'display-sleep'
  isActive(): boolean
  subscribe(listener: () => void): () => void
}

type PowerSaveRequest = 'prevent-app-suspension' | 'prevent-display-sleep'

export interface PowerSavePort {
  start(type: PowerSaveRequest): number
  stop(id: number): unknown
}

/** One process-owned request, independent of window visibility. */
export class PowerSaveController {
  private readonly sources = new Map<object, { activity: WorkActivity; off: () => void }>()
  private needed?: PowerSaveRequest
  private enabled = true
  private request?: { id: number; type: PowerSaveRequest }
  private disposed = false

  constructor(
    private readonly port: PowerSavePort,
    private readonly log: (message: string, error?: unknown) => void,
  ) {}

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    this.refresh()
  }

  watch(key: object, activity: WorkActivity): () => void {
    if (this.disposed) return () => {}
    this.sources.get(key)?.off()
    const off = activity.subscribe(() => this.refresh())
    this.sources.set(key, { activity, off })
    this.refresh()
    return () => this.unwatch(key)
  }

  unwatch(key: object): void {
    const source = this.sources.get(key)
    if (!source) return
    source.off()
    this.sources.delete(key)
    this.refresh()
  }

  private refresh(): void {
    if (this.disposed) return
    const needed = this.demand()
    if (needed === this.needed) return
    this.needed = needed
    if (needed === this.request?.type) return
    this.stop()
    if (needed) this.start(needed)
  }

  private demand(): PowerSaveRequest | undefined {
    if (!this.enabled) return
    let needed: PowerSaveRequest | undefined
    for (const { activity } of this.sources.values()) {
      if (!activity.isActive()) continue
      if (activity.level === 'display-sleep') return 'prevent-display-sleep'
      needed = 'prevent-app-suspension'
    }
    return needed
  }

  /** A real system resume invalidates a native request even if Electron kept its ID. */
  resume(): void {
    if (this.disposed) return
    this.log('系统恢复，重新核对防休眠请求')
    this.needed = this.demand()
    this.stop()
    if (this.needed) this.start(this.needed)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const { off } of this.sources.values()) off()
    this.sources.clear()
    this.needed = undefined
    this.stop()
  }

  private start(type: PowerSaveRequest): void {
    if (this.request) return
    try {
      const id = this.port.start(type)
      this.request = { id, type }
      this.log(`申请防休眠 ${type} ID ${id}`)
    } catch (error) {
      this.log('申请防休眠失败，本次任务不能保证阻止闲置睡眠', error)
    }
  }

  private stop(): void {
    if (!this.request) return
    const { id } = this.request
    try {
      this.port.stop(id)
      this.log(`释放防休眠 ID ${id}`)
      this.request = undefined
    } catch (error) {
      // Keep ownership so a later activity edge or resume cannot create a second request.
      this.log('释放防休眠失败', error)
    }
  }
}
