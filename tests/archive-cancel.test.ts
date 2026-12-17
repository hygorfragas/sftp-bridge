import './helpers/isolated-home.ts'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import { ArchiveJobs } from '../src/worker/archive-jobs.ts'
import { collectLinesWithBudget, openSshExecOpener, startRemoteCommand } from '../src/worker/remote-exec.ts'
import { CancelledError, type RunningTask } from '../src/worker/running-command.ts'
import * as workerMod from '../dist/worker.mjs'
import { waitForJob } from './helpers/archive-jobs.ts'
import { startExecSshServer } from './helpers/exec-ssh-server.ts'

type Worker = Awaited<ReturnType<typeof mountWorker>>

const REAL_TAR = execFileSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim()

async function newWorker(): Promise<Worker> {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true }
      }
    })
  })
  await worker.request('app.bootstrap', { locale: 'en' })
  return worker
}

/**
 * A temp dir with a `bin` folder of fake archive tools that is put first on PATH (the worker's
 * local shell and the in-process SSH server's exec inherit it). Each fake tool records its PID and
 * the PID of the child it starts in `pids`, so a test can check that no process is left over.
 * Everything still alive is killed and PATH restored afterwards, also when an assertion failed.
 */
async function withFakeTools(fn: (ctx: { root: string; bin: string; pidsFile: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sftp-bridge-cancel-'))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const pidsFile = join(root, 'pids')
  const savedPath = process.env.PATH
  const savedPids = process.env.SFTPB_TEST_PIDS
  process.env.PATH = `${bin}:${savedPath}`
  process.env.SFTPB_TEST_PIDS = pidsFile
  try {
    await fn({ root, bin, pidsFile })
  } finally {
    process.env.PATH = savedPath
    if (savedPids === undefined) delete process.env.SFTPB_TEST_PIDS
    else process.env.SFTPB_TEST_PIDS = savedPids
    for (const pid of await readPids(pidsFile)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // gone
      }
    }
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * A fake `tar`/`gzip`/`find` that writes a partial output (`tar -c?f FILE` into FILE, otherwise to
 * stdout), then waits on a long `sleep` child. With `ignoreTerm` both ignore SIGTERM, so only
 * SIGKILL stops them. With `thenRun`, it sleeps `seconds` and then runs the real tool instead.
 */
async function fakeTool(
  bin: string,
  name: string,
  opts: { ignoreTerm?: boolean; thenRun?: string; seconds?: number; stdout?: string } = {}
): Promise<void> {
  const lines = ['#!/bin/sh']
  if (opts.ignoreTerm) lines.push(`trap '' TERM`)
  lines.push(`echo $$ >> "$SFTPB_TEST_PIDS"`)
  if (opts.thenRun) {
    lines.push(`sleep ${opts.seconds ?? 3}`, `exec ${opts.thenRun} "$@"`)
  } else {
    lines.push(
      `case "$1" in -c*f) printf 'partial' > "$2" ;; *) printf '%b' ${JSON.stringify(opts.stdout ?? 'partial')} ;; esac`,
      `sleep ${opts.seconds ?? 300} &`,
      `echo $! >> "$SFTPB_TEST_PIDS"`,
      `wait`
    )
  }
  await writeFile(join(bin, name), `${lines.join('\n')}\n`)
  await chmod(join(bin, name), 0o755)
}

async function readPids(file: string): Promise<number[]> {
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
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = execFileSync('cat', [`/proc/${pid}/stat`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
  } catch {
    return false
  }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** Waits until both fake processes (tool + its sleep child) are recorded and running. */
async function waitForFakeProcesses(pidsFile: string, count = 2): Promise<number[]> {
  await waitUntil(async () => (await readPids(pidsFile)).length >= count, 10_000, 'fake tool started')
  const pids = await readPids(pidsFile)
  for (const pid of pids) assert.ok(isRunning(pid), `process ${pid} runs before the cancel`)
  return pids
}

async function assertAllGone(pids: number[]): Promise<void> {
  // A killed process may stay a zombie for a moment until its parent reaps it.
  await waitUntil(() => pids.every((p) => !isRunning(p)), 3000, `processes ${pids.join(', ')} gone`).catch(() => {
    assert.fail(`still running after cancel: ${pids.filter(isRunning).join(', ')}`)
  })
}

const tempFiles = async (dir: string) =>
  (await readdir(dir)).filter((n) => n.startsWith('.') && (n.includes('.tmp') || n.endsWith('.part') || n.endsWith('.list')))

test('local compress is a job without time limit: the request answers at once, a long run ends as done', async () => {
  await withFakeTools(async ({ root, bin }) => {
    // tar takes 3 s here; a large archive takes minutes. The request must not wait for it (Orca
    // gives a panel request 30 s at most) and nothing may cut the run off.
    await fakeTool(bin, 'tar', { thenRun: REAL_TAR, seconds: 3 })
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'a.txt'), 'A')
    const worker = await newWorker()
    try {
      const started = Date.now()
      const res = await worker.request('fs.compress', {
        side: 'local',
        cwd: root,
        names: ['docs'],
        archiveName: 'bundle',
        format: 'tar.gz'
      })
      assert.ok(Date.now() - started < 1500, `fs.compress answered after ${Date.now() - started} ms`)
      assert.equal(typeof res.jobId, 'string')
      assert.equal(res.archivePath, join(root, 'bundle.tar.gz'))
      const state = await waitForJob(worker, res.jobId)
      assert.deepEqual(state, { status: 'done' })
      assert.equal(execFileSync(REAL_TAR, ['-tzf', res.archivePath], { encoding: 'utf8' }).trim(), 'docs/\ndocs/a.txt')
      assert.deepEqual(await worker.request('archive.wait', { jobId: res.jobId }), { status: 'unknown' })
    } finally {
      await worker.deactivate()
    }
  })
})

test('local cancel stops the whole process group, removes the temp file and reports "cancelled"', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    await mkdir(join(root, 'docs'))
    const worker = await newWorker()
    try {
      const { jobId, archivePath } = await worker.request('fs.compress', {
        side: 'local',
        cwd: root,
        names: ['docs'],
        archiveName: 'bundle',
        format: 'tar.gz'
      })
      const pids = await waitForFakeProcesses(pidsFile)
      assert.equal((await tempFiles(root)).length, 1, 'tar writes into a temp file')
      assert.deepEqual(await worker.request('archive.cancel', { jobId }), { found: true })
      assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [])
      assert.equal((await readdir(root)).includes('bundle.tar.gz'), false, `${archivePath} not created`)
    } finally {
      await worker.deactivate()
    }
  })
})

test('local cancel: tools that ignore SIGTERM are killed after the grace period; a .gz temp file is removed', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'gzip', { ignoreTerm: true })
    await writeFile(join(root, 'data.txt.gz'), 'not really gzip')
    const worker = await newWorker()
    try {
      const { jobId, extractedTo } = await worker.request('fs.extract', {
        side: 'local',
        archivePath: join(root, 'data.txt.gz'),
        destinationDir: root,
        mode: 'overwrite'
      })
      assert.equal(extractedTo, root)
      const pids = await waitForFakeProcesses(pidsFile)
      await waitUntil(async () => (await tempFiles(root)).length === 1, 3000, 'gzip writes into a .part file')
      await worker.request('archive.cancel', { jobId })
      assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [], 'the worker removes what the killed script could not')
      assert.equal((await readdir(root)).includes('data.txt'), false)
    } finally {
      await worker.deactivate()
    }
  })
})

test('worker deactivate cancels running archive jobs (no orphan processes, no temp files)', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    await mkdir(join(root, 'docs'))
    const worker = await newWorker()
    let deactivated = false
    try {
      await worker.request('fs.compress', { side: 'local', cwd: root, names: ['docs'], archiveName: 'b', format: 'tar.gz' })
      const pids = await waitForFakeProcesses(pidsFile)
      await worker.deactivate()
      deactivated = true
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [])
    } finally {
      if (!deactivated) await worker.deactivate()
    }
  })
})

/** Connects the worker to an in-process SSH server whose exec runs real processes. */
async function withRemote(
  setsid: boolean,
  home: string,
  fn: (worker: Worker, remote: { side: 'remote'; hostId: string }) => Promise<void>
): Promise<void> {
  const srv = await startExecSshServer({ setsid })
  const worker = await newWorker()
  try {
    const saved = await worker.request('hosts.save', {
      name: 'Cancel exec test',
      hostname: '127.0.0.1',
      port: srv.port,
      username: 'tester',
      authMethod: 'password',
      password: srv.password,
      // a small folder: the test server lists a whole folder in one SFTP packet
      defaultRemotePath: home
    })
    const conn = await worker.request('connection.connect', { hostId: saved.host.id })
    assert.equal(conn.connection.transportMode, 'ssh2-sftp')
    await fn(worker, { side: 'remote', hostId: saved.host.id })
  } finally {
    await worker.deactivate()
    await srv.close()
  }
}

for (const setsid of [true, false]) {
  const how = setsid ? 'process group (sshd-like setsid)' : 'process tree (no setsid)'
  test(`remote cancel over exec stops the remote ${how}; temp file removed, "cancelled"`, async () => {
    await withFakeTools(async ({ root, bin, pidsFile }) => {
      await fakeTool(bin, 'tar')
      await mkdir(join(root, 'docs'))
      await withRemote(setsid, root, async (worker, remote) => {
        const { jobId } = await worker.request('fs.compress', {
          ...remote,
          cwd: root,
          names: ['docs'],
          archiveName: 'bundle',
          format: 'tar.gz'
        })
        const pids = await waitForFakeProcesses(pidsFile)
        assert.equal((await tempFiles(root)).length, 1)
        await worker.request('archive.cancel', { jobId })
        assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
        await assertAllGone(pids)
        assert.deepEqual(await tempFiles(root), [])
        assert.equal((await readdir(root)).includes('bundle.tar.gz'), false)
      })
    })
  })
}

test('remote: disconnecting while an archive job runs stops the remote process instead of orphaning it', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    await mkdir(join(root, 'docs'))
    await withRemote(true, root, async (worker, remote) => {
      const { jobId } = await worker.request('fs.compress', {
        ...remote,
        cwd: root,
        names: ['docs'],
        archiveName: 'bundle',
        format: 'tar.gz'
      })
      const pids = await waitForFakeProcesses(pidsFile)
      await worker.request('connection.disconnect', { hostId: remote.hostId })
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [])
      assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
    })
  })
})

/**
 * Stands in for the ssh client: runs the last argument like sshd does (`sh -c` in a new session)
 * and relays its output. Like a real ssh client, being killed does not stop the remote command.
 */
async function writeFakeSsh(dir: string): Promise<string> {
  const fakeSsh = join(dir, 'fake-ssh.mjs')
  await writeFile(
    fakeSsh,
    [
      `#!${process.execPath}`,
      `import { spawn } from 'node:child_process'`,
      `const cmd = process.argv[process.argv.length - 1]`,
      `const child = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })`,
      `child.stdout.pipe(process.stdout)`,
      `child.stderr.pipe(process.stderr)`,
      `child.on('close', (code) => process.exit(code ?? 255))`,
      `process.on('SIGTERM', () => process.exit(255))`
    ].join('\n')
  )
  await chmod(fakeSsh, 0o755)
  return fakeSsh
}

test('remote search: aborting, or running out of time, stops the remote find; complete lines found so far are kept', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    // Prints one hit and half of a second one, then keeps "searching".
    await fakeTool(bin, 'find', { stdout: '/srv/hit-one.txt\n/srv/hit-tw' })
    const open = openSshExecOpener(['-T', 'host'], await writeFakeSsh(root))
    // (Without `| head`: head would hold back its output in a stdio buffer, which is the tools'
    // business, not what this test is about.)
    const cmd = 'find /srv -iname "*hit*" -print'

    const controller = new AbortController()
    const aborted = collectLinesWithBudget(startRemoteCommand(open, cmd), 60_000, controller.signal)
    let pids = await waitForFakeProcesses(pidsFile)
    controller.abort()
    assert.deepEqual(await aborted, { lines: ['/srv/hit-one.txt'], cutOff: false })
    await assertAllGone(pids)

    await writeFile(pidsFile, '')
    const outOfTime = await collectLinesWithBudget(startRemoteCommand(open, cmd), 700)
    assert.deepEqual(outOfTime, { lines: ['/srv/hit-one.txt'], cutOff: true })
    pids = await readPids(pidsFile)
    assert.equal(pids.length, 2)
    await assertAllGone(pids)
  })
})

test('OpenSSH exec channels: cancel stops the remote command although closing ssh alone would not', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    const fakeSsh = await writeFakeSsh(root)
    const open = openSshExecOpener(['-T', 'host'], fakeSsh)

    // Closing the channel alone (what the old fixed timeout did) leaves the command running.
    const ch = await open(`tar -czf ${join(root, 'x.tar.gz')} docs`)
    const orphanPids = await waitForFakeProcesses(pidsFile)
    ch.close()
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(orphanPids.every(isRunning), 'closing ssh does not stop the remote command')
    for (const pid of orphanPids) process.kill(pid, 'SIGKILL')
    await writeFile(pidsFile, '')

    const run = startRemoteCommand(open, `tar -czf ${join(root, 'y.tar.gz')} docs`, {
      tempPaths: [join(root, 'y.tar.gz')]
    })
    const pids = await waitForFakeProcesses(pidsFile)
    await run.cancel()
    const outcome = await run.outcome
    assert.equal(outcome.cancelled, true)
    await assertAllGone(pids)
    assert.equal((await readdir(root)).includes('y.tar.gz'), false, 'temp path removed by the kill helper')
  })
})

/** A task that runs until `finish` or `cancel`; counts cancel calls. */
function controllableTask(): RunningTask<{ check?: undefined }> & { finish: () => void; cancels: number } {
  let resolve: (v: { check?: undefined }) => void = () => undefined
  let reject: (e: unknown) => void = () => undefined
  const result = new Promise<{ check?: undefined }>((res, rej) => {
    resolve = res
    reject = rej
  })
  const task = {
    result,
    cancels: 0,
    finish: () => resolve({}),
    async cancel() {
      task.cancels++
      reject(new CancelledError())
    }
  }
  return task
}

test('ArchiveJobs: wait slices, panel close (aborted wait) and an unattended job cancel the work', async () => {
  const jobs = new ArchiveJobs({ waitSliceMs: 60, unattendedGraceMs: 200 })

  // A long job: each wait answers "running" after its slice, then "done" once it ends - once.
  const long = controllableTask()
  const longId = jobs.start(long)
  assert.deepEqual(await jobs.wait(longId), { status: 'running' })
  assert.deepEqual(await jobs.wait(longId), { status: 'running' })
  const pending = jobs.wait(longId)
  long.finish()
  assert.deepEqual(await pending, { status: 'done' })
  assert.deepEqual(await jobs.wait(longId), { status: 'unknown' })
  assert.equal(long.cancels, 0)

  // The panel closes: Orca aborts its open wait request, and nobody else waits -> cancelled.
  const closed = controllableTask()
  const closedId = jobs.start(closed)
  const controller = new AbortController()
  const waiting = jobs.wait(closedId, controller.signal)
  controller.abort()
  await waiting
  assert.equal(closed.cancels, 1)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(jobs.runningCount, 0)

  // Nobody waits at all (the panel went away between two waits) -> cancelled after the grace time.
  const unattended = controllableTask()
  jobs.start(unattended)
  await new Promise((r) => setTimeout(r, 350))
  assert.equal(unattended.cancels, 1)
  assert.equal(jobs.runningCount, 0)

  // Explicit cancel, and cancelAll at shutdown.
  const a = controllableTask()
  const aId = jobs.start(a)
  assert.equal(jobs.cancel(aId), true)
  assert.deepEqual(await jobs.wait(aId), { status: 'cancelled' })
  const b = controllableTask()
  jobs.start(b)
  await jobs.cancelAll()
  assert.equal(b.cancels, 1)
  assert.equal(jobs.cancel('job-unknown'), false)
})
