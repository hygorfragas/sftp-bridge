import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { assert } from 'orca/testing'

/** The PIDs recorded in `file`, one per line (a missing file counts as none). */
export async function readPids(file: string): Promise<number[]> {
  try {
    return (await readFile(file, 'utf8'))
      .split('\n')
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isInteger(n) && n > 1)
  } catch {
    return []
  }
}

/** Alive and not a zombie (a zombie has stopped; it only waits to be reaped). */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform === 'linux') {
    try {
      const stat = execFileSync('cat', [`/proc/${pid}/stat`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
    } catch {
      return false
    }
  }
  try {
    const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    return stat.length > 0 && !stat.startsWith('Z')
  } catch {
    return false
  }
}

export async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

export async function assertAllGone(pids: number[]): Promise<void> {
  // A killed process may stay a zombie for a moment until its parent reaps it.
  await waitUntil(() => pids.every((p) => !isRunning(p)), 3000, `processes ${pids.join(', ')} gone`).catch(() => {
    assert.fail(`still running after cancel: ${pids.filter(isRunning).join(', ')}`)
  })
}

