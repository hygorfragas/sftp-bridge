import { randomBytes } from 'node:crypto'
import type { ArchiveJobState, ExtractCheckResult } from '../shared/types.ts'
import { isCancelled, type RunningTask } from './running-command.ts'

/**
 * Longest a single `archive.wait` request stays open. It must stay well below Orca's panel request
 * timeout (30 s by default), so an aborted wait always means the panel went away, never a timeout.
 */
export const WAIT_SLICE_MS = 20_000
/** A running job nobody waits for (the panel closed between two waits) is cancelled after this. */
export const UNATTENDED_GRACE_MS = 30_000
/** A finished job whose result nobody collects is forgotten after this. */
const UNCOLLECTED_TTL_MS = 10 * 60_000

type FinalState = Exclude<ArchiveJobState, { status: 'running' } | { status: 'unknown' }>

interface Job {
  task: RunningTask<{ check?: ExtractCheckResult }>
  final: FinalState | null
  waiters: Set<(state: ArchiveJobState) => void>
  /** Cancelled because nobody was waiting for it any more: its result is not kept. */
  abandoned: boolean
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * Archive operations run as jobs with no time limit: the panel starts one (and gets its id at
 * once), then keeps one `archive.wait` request open at a time until the job ends. A job ends by
 * itself, by `cancel` (the panel's Cancel action), when the panel closes (its open wait request
 * is aborted), when nobody has waited for it for `UNATTENDED_GRACE_MS`, or on `cancelAll`
 * (worker shutdown). Cancelling stops the processes for real (see `RunningTask.cancel`).
 */
export class ArchiveJobs {
  private readonly jobs = new Map<string, Job>()

  constructor(
    private readonly timing: { waitSliceMs: number; unattendedGraceMs: number } = {
      waitSliceMs: WAIT_SLICE_MS,
      unattendedGraceMs: UNATTENDED_GRACE_MS
    }
  ) {}

  get runningCount(): number {
    let n = 0
    for (const job of this.jobs.values()) if (!job.final) n++
    return n
  }

  start(task: RunningTask<{ check?: ExtractCheckResult }>): string {
    const id = `job-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const job: Job = { task, final: null, waiters: new Set(), abandoned: false, timer: null }
    this.jobs.set(id, job)
    this.armUnattendedTimer(id, job)
    task.result.then(
      (value) => this.finish(id, job, { status: 'done', ...(value.check ? { check: value.check } : {}) }),
      (err: unknown) =>
        this.finish(
          id,
          job,
          isCancelled(err)
            ? { status: 'cancelled' }
            : { status: 'failed', error: err instanceof Error ? err.message : String(err) }
        )
    )
    return id
  }

  /**
   * Resolves with the job's final state as soon as it has one (and then forgets the job), or with
   * `running` after the wait slice. When `signal` aborts (the panel closed) and nobody else waits,
   * the job is cancelled.
   */
  wait(jobId: string, signal?: AbortSignal): Promise<ArchiveJobState> {
    const job = this.jobs.get(jobId)
    if (!job) return Promise.resolve({ status: 'unknown' })
    if (job.final) {
      this.forget(jobId, job)
      return Promise.resolve(job.final)
    }
    this.clearTimer(job)
    return new Promise<ArchiveJobState>((resolve) => {
      let settled = false
      const done = (state: ArchiveJobState, abandon = false): void => {
        if (settled) return
        settled = true
        clearTimeout(slice)
        signal?.removeEventListener('abort', onAbort)
        job.waiters.delete(done)
        if (state.status !== 'running') {
          this.forget(jobId, job)
        } else if (!job.final && job.waiters.size === 0) {
          if (abandon) this.abandon(jobId, job)
          else this.armUnattendedTimer(jobId, job)
        }
        resolve(state)
      }
      const onAbort = (): void => done({ status: 'running' }, true)
      const slice = setTimeout(() => done({ status: 'running' }), this.timing.waitSliceMs)
      job.waiters.add(done)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort)
    })
  }

  /** Asks the job to stop; its waiters then get `cancelled` (or `done`, if it finished first). */
  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId)
    if (!job || job.final) return Boolean(job)
    void job.task.cancel()
    return true
  }

  /** Cancels every running job and waits until all of them have stopped. */
  async cancelAll(): Promise<void> {
    const running = [...this.jobs.entries()].filter(([, job]) => !job.final)
    for (const [, job] of running) job.abandoned = true
    await Promise.allSettled(running.map(([, job]) => job.task.cancel()))
    for (const [id, job] of [...this.jobs]) this.forget(id, job)
  }

  private abandon(jobId: string, job: Job): void {
    job.abandoned = true
    this.clearTimer(job)
    void job.task.cancel()
    if (job.final) this.forget(jobId, job)
  }

  private finish(jobId: string, job: Job, state: FinalState): void {
    if (job.final) return
    job.final = state
    this.clearTimer(job)
    if (job.abandoned) {
      this.forget(jobId, job)
      return
    }
    if (job.waiters.size) {
      for (const waiter of [...job.waiters]) waiter(state)
      return
    }
    job.timer = setTimeout(() => this.forget(jobId, job), UNCOLLECTED_TTL_MS)
    job.timer.unref?.()
  }

  private armUnattendedTimer(jobId: string, job: Job): void {
    this.clearTimer(job)
    job.timer = setTimeout(() => {
      job.timer = null
      if (!job.final && job.waiters.size === 0) this.abandon(jobId, job)
    }, this.timing.unattendedGraceMs)
    job.timer.unref?.()
  }

  private clearTimer(job: Job): void {
    if (job.timer) clearTimeout(job.timer)
    job.timer = null
  }

  private forget(jobId: string, job: Job): void {
    this.clearTimer(job)
    if (this.jobs.get(jobId) === job) this.jobs.delete(jobId)
  }
}
