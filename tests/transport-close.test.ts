import './helpers/isolated-home.ts'
import { generateKeyPairSync } from 'node:crypto'
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Connection, Server as Ssh2ServerType } from 'ssh2'
import '../src/protocol.ts'
import type { TransferItem } from '../src/shared/types.ts'
import * as workerMod from '../dist/worker.mjs'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server } = require('ssh2') as { Server: typeof Ssh2ServerType }
const { STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js') as { STATUS_CODE: Record<string, number> }

const PASSWORD = 'close-test-pass'

/**
 * Minimal in-process SSH2 + SFTP v3 server. With `holdReads`, READ requests are never answered, so a
 * transfer stays in flight until the test closes the connection.
 */
async function startServer(opts: { holdReads: boolean } = { holdReads: false }): Promise<{
  port: number
  sessions: () => number
  reads: () => number
  dropClients: () => void
  close: () => Promise<void>
}> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const files = new Map<string, Buffer>([['/root/big.bin', Buffer.alloc(2 * 1024 * 1024, 0x61)]])
  const clients = new Set<Connection>()
  let sessions = 0
  let reads = 0
  const attrsDir = { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 }
  const attrsFile = (size: number) => ({ mode: 0o100644, size, uid: 0, gid: 0, atime: 0, mtime: 0 })

  const server = new Ssh2Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === PASSWORD) ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('ready', () => {
      sessions++
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const handles = new Map<string, { path: string; dir: boolean; listed?: boolean }>()
          let next = 1
          const norm = (p: string) => (!p || p === '.' ? '/root' : p.replace(/\/+$/, '') || '/')
          sftp.on('REALPATH', (id, p) => {
            const n = norm(p)
            sftp.name(id, [{ filename: n, longname: n, attrs: attrsDir }])
          })
          sftp.on('STAT', (id, p) => {
            const n = norm(p)
            if (n === '/root') return sftp.attrs(id, attrsDir)
            const f = files.get(n)
            if (!f) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.attrs(id, attrsFile(f.length))
          })
          sftp.on('OPENDIR', (id, p) => {
            const h = Buffer.from(`d${next++}`)
            handles.set(h.toString(), { path: norm(p), dir: true })
            sftp.handle(id, h)
          })
          sftp.on('READDIR', (id, h) => {
            const entry = handles.get(h.toString())
            if (!entry || entry.listed) return sftp.status(id, STATUS_CODE.EOF)
            entry.listed = true
            sftp.name(
              id,
              [...files].map(([p, f]) => ({ filename: p.slice(6), longname: p.slice(6), attrs: attrsFile(f.length) }))
            )
          })
          sftp.on('OPEN', (id, p) => {
            const n = norm(p)
            if (!files.has(n)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            const h = Buffer.from(`f${next++}`)
            handles.set(h.toString(), { path: n, dir: false })
            sftp.handle(id, h)
          })
          sftp.on('READ', (id, h, offset, length) => {
            reads++
            if (opts.holdReads) return
            const f = files.get(handles.get(h.toString())?.path || '')
            if (!f || offset >= f.length) return sftp.status(id, STATUS_CODE.EOF)
            sftp.data(id, f.subarray(offset, Math.min(f.length, offset + length)))
          })
          sftp.on('CLOSE', (id, h) => {
            handles.delete(h.toString())
            sftp.status(id, STATUS_CODE.OK)
          })
        })
      })
    })
  })

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  return {
    port: (server.address() as { port: number }).port,
    sessions: () => sessions,
    reads: () => reads,
    dropClients: () => {
      for (const c of clients) c.end()
    },
    close: () =>
      new Promise<void>((res) => {
        for (const c of clients) c.end()
        server.close(() => res())
      })
  }
}

type Worker = Awaited<ReturnType<typeof mountWorker>>

async function mountTestWorker(): Promise<Worker> {
  return mountWorker(workerMod, {
    host: mockHost({
      results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } }
    })
  })
}

async function savePasswordHost(worker: Worker, port: number, name: string): Promise<string> {
  const saved = await worker.request('hosts.save', {
    name,
    hostname: '127.0.0.1',
    port,
    username: 'tester',
    authMethod: 'password',
    password: PASSWORD,
    defaultRemotePath: '/root'
  })
  return saved.host.id
}

async function transferItems(worker: Worker): Promise<TransferItem[]> {
  return (await worker.request('transfers.list')).snapshot.items
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs: number, what: () => string | Promise<string>): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${await what()}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Resolves to how a promise settled, or 'pending' if it did not settle within `ms`. */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<'resolved' | 'rejected' | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'pending'>((res) => {
    timer = setTimeout(() => res('pending'), ms)
  })
  const outcome = p.then(
    () => 'resolved' as const,
    () => 'rejected' as const
  )
  const result = await Promise.race([outcome, timeout])
  clearTimeout(timer)
  return result
}

/**
 * Starts two downloads whose READs the server never answers, closes the connection with
 * `closeConnection`, and checks that both end as error and that the queue still runs new work.
 */
async function runStalledDownloads(
  closeConnection: (worker: Worker, hostId: string, server: Awaited<ReturnType<typeof startServer>>) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-close-'))
  const opts = { holdReads: true }
  const server = await startServer(opts)
  let mounted: Worker | null = null
  try {
    const worker = await mountTestWorker()
    mounted = worker
    const hostId = await savePasswordHost(worker, server.port, 'Stall Box')
    await worker.request('connection.connect', { hostId })
    const download = (name: string) =>
      worker.request('transfers.enqueue', {
        hostId,
        direction: 'download',
        items: [{ sourcePath: '/root/big.bin', targetDir: dir, isDirectory: false, name, size: 1 }]
      })
    await download('a.bin')
    await download('b.bin')

    await waitUntil(
      async () => server.reads() > 0 && (await transferItems(worker)).filter((i) => i.status === 'running').length === 2,
      8000,
      () => 'both transfers to send READs'
    )
    await closeConnection(worker, hostId, server)

    await waitUntil(
      async () => (await transferItems(worker)).every((i) => i.status === 'error'),
      4000,
      async () => `transfers to fail (statuses: ${(await transferItems(worker)).map((i) => i.status).join(', ')})`
    )

    // Both queue slots are free again: a new download reconnects and completes.
    opts.holdReads = false
    await download('c.bin')
    await waitUntil(
      async () => (await transferItems(worker)).some((i) => i.name === 'c.bin' && i.status === 'completed'),
      8000,
      async () => `a new download to complete (statuses: ${(await transferItems(worker)).map((i) => `${i.name}=${i.status}`).join(', ')})`
    )
    assert.equal((await stat(join(dir, 'c.bin'))).size, 2 * 1024 * 1024)

    await worker.request('connection.disconnect', {})
  } finally {
    await mounted?.deactivate()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

// Bug: after the session closed, every SFTP request (including closeHandle in the transfer's
// finally block) stayed unanswered forever, so the transfer stayed "running" and kept its slot.
test('disconnecting a host ends its running transfers as error and frees their queue slots', async () => {
  await runStalledDownloads(async (worker, hostId) => {
    await worker.request('connection.disconnect', { hostId })
  })
})

test('a connection dropped by the server ends its running transfers as error and frees their slots', async () => {
  await runStalledDownloads(async (_worker, _hostId, server) => {
    server.dropClients()
  })
})

/**
 * A fake `ssh` that speaks just enough SFTP v3 for a download. On the first READ it touches the
 * marker file, closes its stdin (so the worker's next write fails with EPIPE) without answering and
 * exits half a second later.
 */
const FAKE_SSH = `
// The script has no file extension and may run inside a "type": "module" package, where it is
// loaded as ESM and require does not exist.
const fs = process.getBuiltinModule('node:fs')
// An effective-config lookup (ssh -G) gets an answer like OpenSSH's; only real sessions speak SFTP.
if (process.argv.slice(2).includes('-G')) {
  process.stdout.write('user tester\\nhostname 127.0.0.1\\nport 1\\nstricthostkeychecking ask\\n')
  process.exit(0)
}
let buf = Buffer.alloc(0)
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }
const str = (s) => { const b = Buffer.from(s); return Buffer.concat([u32(b.length), b]) }
const send = (type, body) => {
  const payload = Buffer.concat([Buffer.from([type]), body])
  process.stdout.write(Buffer.concat([u32(payload.length), payload]))
}
const attrs = () => {
  const size = Buffer.alloc(8)
  size.writeBigUInt64BE(1048576n)
  return Buffer.concat([u32(0x1 | 0x4 | 0x8), size, u32(0o100644), u32(0), u32(0)])
}
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  while (buf.length >= 4) {
    const len = buf.readUInt32BE(0)
    if (buf.length < 4 + len) break
    const type = buf[4]
    const id = len >= 5 ? buf.readUInt32BE(5) : 0
    buf = buf.subarray(4 + len)
    if (type === 1) send(2, u32(3))
    else if (type === 17 || type === 7) send(105, Buffer.concat([u32(id), attrs()]))
    else if (type === 3) send(102, Buffer.concat([u32(id), str('h1')]))
    else if (type === 16) send(104, Buffer.concat([u32(id), u32(1), str('/root'), str('/root'), u32(0)]))
    else if (type === 5) {
      fs.writeFileSync(process.env.FAKE_SSH_MARKER, 'read')
      process.stdin.pause()
      fs.closeSync(0)
      setTimeout(() => process.exit(0), 500)
      return
    } else send(101, Buffer.concat([u32(id), u32(0), str(''), str('')]))
  }
})
`

// OpenSSH mode: writing to ssh after it closed its stdin fails with EPIPE, which crashed the worker
// without an 'error' listener; requests sent after ssh had exited were dropped and never answered.
test('OpenSSH mode survives EPIPE and ends the transfer as error once ssh is gone', async () => {
  const fakeDir = await mkdtemp(join(tmpdir(), 'sftp-bridge-fake-ssh-'))
  const oldPath = process.env.PATH
  const marker = join(fakeDir, 'read-received')
  let mounted: Worker | null = null
  try {
    await writeFile(join(fakeDir, 'ssh'), `#!${process.execPath}\n${FAKE_SSH}`)
    await chmod(join(fakeDir, 'ssh'), 0o755)
    process.env.PATH = `${fakeDir}:${oldPath}`
    process.env.FAKE_SSH_MARKER = marker

    const worker = await mountTestWorker()
    mounted = worker
    // Port 1 makes the ssh2 fallback fail at once should the fake ssh not be used.
    const saved = await worker.request('hosts.save', {
      name: 'Fake OpenSSH',
      hostname: '127.0.0.1',
      port: 1,
      username: 'tester',
      authMethod: 'openssh'
    })
    const hostId = saved.host.id
    await worker.request('transfers.enqueue', {
      hostId,
      direction: 'download',
      items: [{ sourcePath: '/root/big.bin', targetDir: fakeDir, isDirectory: false, name: 'big.bin', size: 1 }]
    })
    await waitUntil(
      async () => {
        try {
          await stat(marker)
          return true
        } catch {
          return false
        }
      },
      8000,
      async () => `the fake ssh to receive a READ (statuses: ${(await transferItems(worker)).map((i) => `${i.status} ${i.error ?? ''}`).join(', ')})`
    )
    await new Promise((r) => setTimeout(r, 100))

    // This request is written into the closed pipe: EPIPE.
    assert.equal(await settleWithin(worker.request('fs.list', { side: 'remote', path: '/root', hostId }), 3000), 'rejected')
    await waitUntil(
      async () => (await transferItems(worker)).every((i) => i.status === 'error'),
      4000,
      async () => `the transfer to fail (statuses: ${(await transferItems(worker)).map((i) => i.status).join(', ')})`
    )

  } finally {
    await mounted?.deactivate()
    process.env.PATH = oldPath
    delete process.env.FAKE_SSH_MARKER
    await rm(fakeDir, { recursive: true, force: true })
  }
})

// Bug: concurrent connects for the same host each opened an SSH session; the loser was never ended.
test('concurrent connects to one host share a single SSH session', async () => {
  const server = await startServer()
  let mounted: Worker | null = null
  try {
    const worker = await mountTestWorker()
    mounted = worker
    const hostId = await savePasswordHost(worker, server.port, 'Coalesce Box')
    const [a, b] = await Promise.all([
      worker.request('connection.connect', { hostId }),
      worker.request('connection.connect', { hostId })
    ])
    assert.equal(a.connection.connected, true)
    assert.equal(b.connection.connected, true)
    assert.equal(server.sessions(), 1)

    await worker.request('connection.disconnect', {})
  } finally {
    await mounted?.deactivate()
    await server.close()
  }
})
