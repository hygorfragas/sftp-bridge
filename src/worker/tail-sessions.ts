import { UNATTENDED_GRACE_MS, WAIT_SLICE_MS } from './archive-jobs.ts'

interface Session {
  stop: () => Promise<void>
  watchers: Set<(open: boolean) => void>
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * The open live-log viewers' tails. Orca tells the worker nothing when a panel closes; it only
 * aborts the panel's open requests. So, like an archive job, a tail lives on a lease: the panel
 * keeps one `tail.watch` request open at a time while its viewer is open. A tail stops when the
 * panel stops it (`tail.stop`, also when it opens another file), when the panel closes (its open
 * watch is aborted and nobody else watches), when nobody has watched it for `UNATTENDED_GRACE_MS`,
 * or on `stopAll` (worker shutdown). Stopping ends the tail process, on a remote host too.
 */
export class TailSessions {
  private readonly sessions = new Map<string, Session>()

  constructor(
    private readonly timing: { waitSliceMs: number; unattendedGraceMs: number } = {
      waitSliceMs: WAIT_SLICE_MS,
      unattendedGraceMs: UNATTENDED_GRACE_MS
    }
  ) {}

  get size(): number {
    return this.sessions.size
  }

  add(tailId: string, stop: () => Promise<void>): void {
    const session: Session = { stop, watchers: new Set(), timer: null }
    this.sessions.set(tailId, session)
    this.armUnattendedTimer(tailId, session)
  }

  /** The tail ended by itself: its watchers learn it, and it is forgotten. */
  ended(tailId: string): void {
    const session = this.sessions.get(tailId)
    if (session) this.forget(tailId, session)
  }

  /** Stops the tail and resolves once its process has stopped. Unknown ids are ignored. */
  async stop(tailId: string): Promise<void> {
    const session = this.sessions.get(tailId)
    if (!session) return
    this.forget(tailId, session)
    await session.stop()
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.sessions.keys()].map((id) => this.stop(id)))
  }

  /**
   * Resolves with `false` once the tail is gone (or unknown), with `true` after the wait slice.
   * When `signal` aborts (the panel closed) and nobody else watches, the tail is stopped.
   */
  watch(tailId: string, signal?: AbortSignal): Promise<boolean> {
    const session = this.sessions.get(tailId)
    if (!session) return Promise.resolve(false)
    this.clearTimer(session)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const done = (open: boolean, abandon = false): void => {
        if (settled) return
        settled = true
        clearTimeout(slice)
        signal?.removeEventListener('abort', onAbort)
        session.watchers.delete(done)
        if (open && this.sessions.get(tailId) === session && session.watchers.size === 0) {
          if (abandon) void this.stop(tailId)
          else this.armUnattendedTimer(tailId, session)
        }
        resolve(open && this.sessions.get(tailId) === session)
      }
      const onAbort = (): void => done(true, true)
      const slice = setTimeout(() => done(true), this.timing.waitSliceMs)
      session.watchers.add(done)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort)
    })
  }

  private armUnattendedTimer(tailId: string, session: Session): void {
    this.clearTimer(session)
    session.timer = setTimeout(() => {
      session.timer = null
      if (session.watchers.size === 0) void this.stop(tailId)
    }, this.timing.unattendedGraceMs)
    session.timer.unref?.()
  }

  private clearTimer(session: Session): void {
    if (session.timer) clearTimeout(session.timer)
    session.timer = null
  }

  private forget(tailId: string, session: Session): void {
    this.clearTimer(session)
    if (this.sessions.get(tailId) === session) this.sessions.delete(tailId)
    for (const watcher of [...session.watchers]) watcher(false)
  }
}
