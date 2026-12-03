import './helpers/isolated-home.ts'
import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Server as Ssh2ServerType } from 'ssh2'
import '../src/protocol.ts'
import * as workerMod from '../dist/worker.mjs'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server } = require('ssh2') as { Server: typeof Ssh2ServerType }
const { STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js') as { STATUS_CODE: Record<string, number> }

type Worker = Awaited<ReturnType<typeof mountWorker>>

/** Mounts a worker in a fresh temp dir and always cleans up, so a failing assertion cannot hang the run. */
async function withWorker(prefix: string, fn: (worker: Worker, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), prefix))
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
  try {
    await worker.request('app.bootstrap', { locale: 'en' })
    await fn(worker, root)
  } finally {
    await worker.deactivate().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * Fixture: `<root>/src/pkg/{keep.txt,sub/fresh.txt}` packed as `<root>/work/a.<ext>` (zip, tar.gz,
 * tar.bz2, tar). `resetLocalCopy` creates `<root>/work/pkg/keep.txt` with local content.
 */
async function archiveFixture(root: string): Promise<{ work: string; archives: Record<string, string> }> {
  const src = join(root, 'src')
  const work = join(root, 'work')
  await mkdir(join(src, 'pkg', 'sub'), { recursive: true })
  await mkdir(work, { recursive: true })
  await writeFile(join(src, 'pkg', 'keep.txt'), 'from-archive')
  await writeFile(join(src, 'pkg', 'sub', 'fresh.txt'), 'fresh')
  const archives = {
    zip: join(work, 'a.zip'),
    'tar.gz': join(work, 'a.tar.gz'),
    'tar.bz2': join(work, 'a.tar.bz2'),
    tar: join(work, 'a.tar')
  }
  execFileSync('zip', ['-q', '-r', archives.zip, 'pkg'], { cwd: src })
  execFileSync('tar', ['-czf', archives['tar.gz'], 'pkg'], { cwd: src })
  execFileSync('tar', ['-cjf', archives['tar.bz2'], 'pkg'], { cwd: src })
  execFileSync('tar', ['-cf', archives.tar, 'pkg'], { cwd: src })
  return { work, archives }
}

async function resetLocalCopy(work: string): Promise<void> {
  await rm(join(work, 'pkg'), { recursive: true, force: true })
  await mkdir(join(work, 'pkg'), { recursive: true })
  await writeFile(join(work, 'pkg', 'keep.txt'), 'local-edit')
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

const tempLeftovers = async (dir: string) =>
  (await readdir(dir)).filter((n) => n.includes('.tmp') || n.endsWith('.part'))

const readText = (...parts: string[]) => readFile(join(...parts), 'utf8')

test('extract: "keep" keeps existing files, "overwrite" replaces them, the check lists them (zip, tar.*)', async () => {
  await withWorker('sftp-bridge-extract-', async (worker, root) => {
    const { work, archives } = await archiveFixture(root)
    for (const [kind, archivePath] of Object.entries(archives)) {
      await resetLocalCopy(work)
      await worker.request('fs.extract', { side: 'local', archivePath, destinationDir: work, mode: 'keep' })
      assert.equal(await readText(work, 'pkg', 'keep.txt'), 'local-edit', `${kind}: keep must not overwrite`)
      assert.equal(await readText(work, 'pkg', 'sub', 'fresh.txt'), 'fresh', `${kind}: new files are extracted`)

      await worker.request('fs.extract', { side: 'local', archivePath, destinationDir: work, mode: 'overwrite' })
      assert.equal(await readText(work, 'pkg', 'keep.txt'), 'from-archive', `${kind}: overwrite replaces`)

      await resetLocalCopy(work)
      const check = await worker.request('fs.extractCheck', { side: 'local', archivePath, destinationDir: work })
      assert.equal(check.checked, true, `${kind}: listing should work`)
      assert.deepEqual(check.conflicts, ['pkg/keep.txt'], `${kind}: only the existing file conflicts, folders do not`)
      assert.equal(check.conflictCount, 1)
      assert.equal(check.truncated, false)
      assert.equal(check.entriesChecked >= 3, true, `${kind}: all entries were checked`)
      assert.equal(check.suggestedSubfolder, 'a')
    }

    // Without a mode, extraction never overwrites.
    await resetLocalCopy(work)
    await worker.request('fs.extract', { side: 'local', archivePath: archives.zip, destinationDir: work })
    assert.equal(await readText(work, 'pkg', 'keep.txt'), 'local-edit')

    // "Extract into a new folder" uses the suggested, not yet existing name.
    await mkdir(join(work, 'a'))
    const check = await worker.request('fs.extractCheck', {
      side: 'local',
      archivePath: archives.zip,
      destinationDir: work,
      createSubfolder: true
    })
    assert.equal(check.targetDir, join(work, 'a'))
    assert.equal(check.conflictCount, 0, 'an empty existing folder has no conflicts')
    assert.equal(check.suggestedSubfolder, 'a-2')
    const res = await worker.request('fs.extract', {
      side: 'local',
      archivePath: archives.zip,
      destinationDir: work,
      createSubfolder: true,
      subfolderName: 'a-2'
    })
    assert.equal(res.extractedTo, join(work, 'a-2'))
    assert.equal(await readText(work, 'a-2', 'pkg', 'keep.txt'), 'from-archive')
    await assert.rejects(() =>
      worker.request('fs.extract', {
        side: 'local',
        archivePath: archives.zip,
        destinationDir: work,
        createSubfolder: true,
        subfolderName: '../escape'
      })
    )
  })
})

test('extract check: entry names are untrusted - "/" prefix checked as relative, ".." counted, nothing executed', async () => {
  await withWorker('sftp-bridge-extract-', async (worker, root) => {
    const work = join(root, 'work')
    await mkdir(join(work, 'dir'), { recursive: true })
    await writeFile(join(work, 'abs.txt'), 'x')
    await writeFile(join(work, 'ok.txt'), 'x')
    await writeFile(join(work, '$(touch pwned).txt'), 'x')
    await writeFile(join(root, 'evil.txt'), 'outside')
    const archivePath = join(work, 'odd.tar')
    // Python's tarfile stores member names verbatim, including "/" prefixes and "..".
    const script = [
      'import io, sys, tarfile',
      "t = tarfile.open(sys.argv[1], 'w')",
      "for name in ['/abs.txt', '../evil.txt', 'a/../../evil.txt', 'ok.txt', 'new.txt', '$(touch pwned).txt']:",
      '    info = tarfile.TarInfo(name); info.size = 1',
      "    t.addfile(info, io.BytesIO(b'y'))",
      "d = tarfile.TarInfo('dir'); d.type = tarfile.DIRTYPE; t.addfile(d)",
      't.close()'
    ].join('\n')
    execFileSync('python3', ['-I', '-c', script, archivePath])

    const check = await worker.request('fs.extractCheck', { side: 'local', archivePath, destinationDir: work })
    assert.equal(check.checked, true)
    assert.deepEqual([...check.conflicts].sort(), ['$(touch pwned).txt', 'abs.txt', 'ok.txt'])
    assert.equal(check.conflictCount, 3)
    assert.equal(check.unsafeCount, 2)
    assert.equal(await exists(join(work, 'pwned')), false, 'entry names must never be executed')
    assert.equal(await readText(root, 'evil.txt'), 'outside')
  })
})

test('extract: a single .gz never truncates the existing file, also when gzip fails', async () => {
  await withWorker('sftp-bridge-gz-', async (worker, root) => {
    // Broken archive: gzip fails; the existing file must survive even in overwrite mode.
    await writeFile(join(root, 'data.txt'), 'precious')
    await writeFile(join(root, 'data.txt.gz'), 'this is not gzip data')
    const archivePath = join(root, 'data.txt.gz')
    await assert.rejects(() =>
      worker.request('fs.extract', { side: 'local', archivePath, destinationDir: root, mode: 'overwrite' })
    )
    assert.equal(await readText(root, 'data.txt'), 'precious')
    assert.deepEqual(await tempLeftovers(root), [])

    // Valid archive: keep skips the existing file, overwrite replaces it, the check names it.
    execFileSync('sh', ['-c', 'printf new-content | gzip -c > "$1"', 'sh', archivePath])
    await worker.request('fs.extract', { side: 'local', archivePath, destinationDir: root, mode: 'keep' })
    assert.equal(await readText(root, 'data.txt'), 'precious')
    await worker.request('fs.extract', { side: 'local', archivePath, destinationDir: root, mode: 'overwrite' })
    assert.equal(await readText(root, 'data.txt'), 'new-content')
    assert.deepEqual(await tempLeftovers(root), [])

    const check = await worker.request('fs.extractCheck', { side: 'local', archivePath, destinationDir: root })
    assert.equal(check.checked, true)
    assert.deepEqual(check.conflicts, ['data.txt'])
  })
})

test('compress: "replace" builds a fresh archive - zip never adds to the old one', async () => {
  await withWorker('sftp-bridge-compress-', async (worker, root) => {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'a.txt'), 'A')
    await writeFile(join(root, 'other.txt'), 'O')
    for (const format of ['zip', 'tar.gz'] as const) {
      const base = { side: 'local' as const, cwd: root, archiveName: 'bundle', format }
      const first = await worker.request('fs.compress', { ...base, names: ['docs'] })
      await worker.request('fs.compress', { ...base, names: ['other.txt'], replace: true })
      const listing =
        format === 'zip'
          ? execFileSync('unzip', ['-Z1', first.archivePath], { encoding: 'utf8' })
          : execFileSync('tar', ['-tzf', first.archivePath], { encoding: 'utf8' })
      assert.deepEqual(listing.trim().split('\n'), ['other.txt'], `${format}: replaced archive holds only the new items`)
      assert.deepEqual(await tempLeftovers(root), [])
    }
  })
})

test('compress: an existing archive is never touched without "replace"; the check suggests a free name', async () => {
  await withWorker('sftp-bridge-compress-', async (worker, root) => {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'a.txt'), 'A')
    await writeFile(join(root, 'other.txt'), 'O')
    for (const format of ['tar.gz', 'zip'] as const) {
      const ext = format === 'zip' ? 'zip' : 'tar.gz'
      const base = { side: 'local' as const, cwd: root, archiveName: 'bundle', format }
      const first = await worker.request('fs.compress', { ...base, names: ['docs'] })
      assert.equal(first.archivePath, join(root, `bundle.${ext}`))
      const before = await readFile(first.archivePath)

      await assert.rejects(() => worker.request('fs.compress', { ...base, names: ['other.txt'] }), /already exists/)
      assert.deepEqual(await readFile(first.archivePath), before, `${format}: existing archive must stay untouched`)
      assert.deepEqual(await tempLeftovers(root), [])

      const check = await worker.request('fs.compressCheck', { ...base, names: ['other.txt'] })
      assert.equal(check.exists, true)
      assert.equal(check.archiveName, `bundle.${ext}`)
      assert.equal(check.suggestedName, `bundle-2.${ext}`)
      const free = await worker.request('fs.compressCheck', { ...base, archiveName: 'unused', names: ['other.txt'] })
      assert.equal(free.exists, false)
      assert.equal(free.suggestedName, null)
    }
  })
})

test('compress: the archive can never replace one of its own inputs', async () => {
  await withWorker('sftp-bridge-compress-', async (worker, root) => {
    execFileSync('sh', ['-c', 'printf payload > p.txt && tar -czf x.tar.gz p.txt'], { cwd: root })
    const before = await readFile(join(root, 'x.tar.gz'))
    const base = { side: 'local' as const, cwd: root, names: ['x.tar.gz'], archiveName: 'x.tar.gz', format: 'tar.gz' as const }
    for (const replace of [false, true]) {
      await assert.rejects(() => worker.request('fs.compress', { ...base, replace }), /would replace one of the items/)
    }
    assert.deepEqual(await readFile(join(root, 'x.tar.gz')), before)
    await assert.rejects(() => worker.request('fs.compressCheck', base), /would replace one of the items/)
  })
})

test('compress: a failed run leaves the old archive intact and no partial file behind', async () => {
  await withWorker('sftp-bridge-compress-', async (worker, root) => {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'a.txt'), 'A')
    await writeFile(join(root, 'other.txt'), 'O')
    const base = { side: 'local' as const, cwd: root, archiveName: 'bundle', format: 'tar.gz' as const }
    await worker.request('fs.compress', { ...base, names: ['docs'] })
    const before = await readFile(join(root, 'bundle.tar.gz'))
    // "ghost" does not exist: tar writes the other item, then fails.
    await assert.rejects(() => worker.request('fs.compress', { ...base, names: ['other.txt', 'ghost'], replace: true }))
    assert.deepEqual(await readFile(join(root, 'bundle.tar.gz')), before)
    assert.deepEqual(await tempLeftovers(root), [])

    // A failed first run leaves no archive under the final name either.
    await assert.rejects(() => worker.request('fs.compress', { ...base, archiveName: 'fresh', names: ['ghost'] }))
    assert.equal(await exists(join(root, 'fresh.tar.gz')), false)
    assert.deepEqual(await tempLeftovers(root), [])
  })
})

/**
 * In-process SSH server whose SFTP subsystem serves the real local file system (read-only subset)
 * and whose `exec` runs the command in /bin/sh, so the remote archive commands run for real over
 * the ssh2 transport. Listens on 127.0.0.1 only, on a random port, for the duration of the test.
 */
async function startExecSshServer(): Promise<{ port: number; password: string; close: () => Promise<void> }> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const password = 'archive-test-pass'
  const clients = new Set<{ end: () => void }>()
  const toAttrs = (st: { mode: number; size: number; mtimeMs: number }) => ({
    mode: st.mode,
    size: st.size,
    uid: 0,
    gid: 0,
    atime: Math.floor(st.mtimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000)
  })
  const server = new Ssh2Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === password) ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec()
          const child = spawn('/bin/sh', ['-c', info.command], { stdio: ['ignore', 'pipe', 'pipe'] })
          child.stdout.on('data', (d: Buffer) => stream.write(d))
          child.stderr.on('data', (d: Buffer) => stream.stderr.write(d))
          child.on('close', (code) => {
            stream.exit(code ?? 1)
            stream.end()
          })
        })
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const dirHandles = new Map<string, { path: string; done: boolean }>()
          let nextH = 1
          const statReply = (reqId: number, p: string, useLstat: boolean) => {
            ;(useLstat ? lstat(p) : stat(p)).then(
              (st) => sftp.attrs(reqId, toAttrs(st)),
              () => sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
            )
          }
          sftp.on('REALPATH', (reqId, p) => {
            const path = !p || p === '.' ? tmpdir() : p
            sftp.name(reqId, [{ filename: path, longname: path, attrs: toAttrs({ mode: 0o040755, size: 0, mtimeMs: 0 }) }])
          })
          sftp.on('STAT', (reqId, p) => statReply(reqId, p, false))
          sftp.on('LSTAT', (reqId, p) => statReply(reqId, p, true))
          sftp.on('OPENDIR', (reqId, p) => {
            stat(p).then(
              (st) => {
                if (!st.isDirectory()) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
                const id = `d${nextH++}`
                dirHandles.set(id, { path: p, done: false })
                sftp.handle(reqId, Buffer.from(id))
              },
              () => sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
            )
          })
          sftp.on('READDIR', (reqId, handle) => {
            const entry = dirHandles.get(handle.toString())
            if (!entry || entry.done) return sftp.status(reqId, STATUS_CODE.EOF)
            entry.done = true
            void readdir(entry.path).then(async (names) => {
              const items = []
              for (const name of names) {
                try {
                  items.push({ filename: name, longname: name, attrs: toAttrs(await lstat(join(entry.path, name))) })
                } catch {
                  // vanished meanwhile
                }
              }
              if (!items.length) return sftp.status(reqId, STATUS_CODE.EOF)
              sftp.name(reqId, items)
            })
          })
          sftp.on('CLOSE', (reqId, handle) => {
            dirHandles.delete(handle.toString())
            sftp.status(reqId, STATUS_CODE.OK)
          })
        })
      })
    })
  })
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  const { port } = server.address() as { port: number }
  return {
    port,
    password,
    close: () =>
      new Promise<void>((res) => {
        for (const c of clients) c.end()
        server.close(() => res())
      })
  }
}

test('remote (ssh2 exec): extract check, keep/overwrite, .gz failure and compress conflicts', async () => {
  const srv = await startExecSshServer()
  try {
    await withWorker('sftp-bridge-remote-archive-', async (worker, root) => {
      const saved = await worker.request('hosts.save', {
        name: 'Archive exec test',
        hostname: '127.0.0.1',
        port: srv.port,
        username: 'tester',
        authMethod: 'password',
        password: srv.password,
        defaultRemotePath: root
      })
      const hostId = saved.host.id
      const conn = await worker.request('connection.connect', { hostId })
      assert.equal(conn.connection.transportMode, 'ssh2-sftp')
      const remote = { side: 'remote' as const, hostId }

      const { work, archives } = await archiveFixture(root)
      await resetLocalCopy(work)
      await worker.request('fs.extract', { ...remote, archivePath: archives['tar.gz'], destinationDir: work, mode: 'keep' })
      assert.equal(await readText(work, 'pkg', 'keep.txt'), 'local-edit')
      assert.equal(await readText(work, 'pkg', 'sub', 'fresh.txt'), 'fresh')
      await worker.request('fs.extract', { ...remote, archivePath: archives.zip, destinationDir: work, mode: 'overwrite' })
      assert.equal(await readText(work, 'pkg', 'keep.txt'), 'from-archive')

      await writeFile(join(work, 'data.txt'), 'precious')
      await writeFile(join(work, 'data.txt.gz'), 'broken')
      await assert.rejects(() =>
        worker.request('fs.extract', { ...remote, archivePath: join(work, 'data.txt.gz'), destinationDir: work, mode: 'overwrite' })
      )
      assert.equal(await readText(work, 'data.txt'), 'precious')

      const zipBefore = await readFile(archives.zip)
      const compressBase = { ...remote, cwd: work, archiveName: 'a', format: 'zip' as const }
      await assert.rejects(() => worker.request('fs.compress', { ...compressBase, names: ['data.txt'] }), /already exists/)
      assert.deepEqual(await readFile(archives.zip), zipBefore)

      await resetLocalCopy(work)
      const check = await worker.request('fs.extractCheck', { ...remote, archivePath: archives['tar.gz'], destinationDir: work })
      assert.equal(check.checked, true)
      assert.deepEqual(check.conflicts, ['pkg/keep.txt'])

      const cc = await worker.request('fs.compressCheck', { ...compressBase, names: ['pkg'] })
      assert.equal(cc.exists, true)
      assert.equal(cc.suggestedName, 'a-2.zip')
      await worker.request('fs.compress', { ...compressBase, names: ['data.txt'], replace: true })
      assert.equal(execFileSync('unzip', ['-Z1', archives.zip], { encoding: 'utf8' }).trim(), 'data.txt')

      await worker.request('connection.disconnect', {})
      await worker.request('hosts.delete', { hostId })
    })
  } finally {
    await srv.close()
  }
})
