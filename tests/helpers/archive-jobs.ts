import type { mountWorker } from 'orca/testing'
import '../../src/protocol.ts'
import type { ArchiveJobState, ExtractCheckResult } from '../../src/shared/types.ts'

type Worker = Awaited<ReturnType<typeof mountWorker>>
type Input<K extends 'fs.compress' | 'fs.extract' | 'fs.extractCheck'> = import('orca').PluginRequestInput<K>

/** Waits like the panel does (one `archive.wait` at a time) until the job ends. */
export async function waitForJob(worker: Worker, jobId: string): Promise<ArchiveJobState> {
  for (;;) {
    const state = await worker.request('archive.wait', { jobId })
    if (state.status !== 'running') return state
  }
}

/** The job's `done` state; any other end throws (a failure with the job's error message). */
async function expectDone(worker: Worker, jobId: string): Promise<Extract<ArchiveJobState, { status: 'done' }>> {
  const state = await waitForJob(worker, jobId)
  if (state.status === 'done') return state
  throw new Error(state.status === 'failed' ? state.error : `job ended as ${state.status}`)
}

/** Runs `fs.compress` to the end, like the former blocking request. */
export async function compressJob(worker: Worker, input: Input<'fs.compress'>): Promise<{ archivePath: string }> {
  const { jobId, archivePath } = await worker.request('fs.compress', input)
  await expectDone(worker, jobId)
  return { archivePath }
}

/** Runs `fs.extract` to the end, like the former blocking request. */
export async function extractJob(worker: Worker, input: Input<'fs.extract'>): Promise<{ extractedTo: string }> {
  const { jobId, extractedTo } = await worker.request('fs.extract', input)
  await expectDone(worker, jobId)
  return { extractedTo }
}

/** Runs `fs.extractCheck` to the end and returns the check. */
export async function extractCheckJob(worker: Worker, input: Input<'fs.extractCheck'>): Promise<ExtractCheckResult> {
  const { jobId } = await worker.request('fs.extractCheck', input)
  const state = await expectDone(worker, jobId)
  if (!state.check) throw new Error('extract check without result')
  return state.check
}
