import './helpers/isolated-home.ts'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Server as Ssh2ServerType } from 'ssh2'
import '../src/protocol.ts'
import { isSafeEntryName } from '../src/shared/file-utils.ts'
import type { FileEntry, TransferItem } from '../src/shared/types.ts'
import { TransferManager } from '../src/worker/transfer-manager.ts'
import type { RemoteTransport } from '../src/worker/transport-types.ts'
import * as workerMod from '../dist/worker.mjs'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server } = require('ssh2') as { Server: typeof Ssh2ServerType }
const { STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js') as { STATUS_CODE: Record<string, number> }

const exists = (p: string) => stat(p).then(() => true, () => false)

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 6000): Promise<T> {
  const start = Date.now()
  while (true) {
    const value = await fn()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 20))
  }
}

const settled = (item: TransferItem | undefined) =>
  item && (item.status === 'completed' || item.status === 'error') ? item : undefined

function fileEntry(dir: string, name: string, size: number): FileEntry {
  return {
    name,
    path: posix.join(dir, name.replace(/\//g, '_')),
    isDirectory: false,
    isSymlink: false,
    size,
    mtimeMs: 0,
    mode: 0o100644,
    permissions: 'rw-r--r--',
    isHidden: false,
    isArchive: false,
    archiveType: null,
    isEditableText: false,
    isImage: false,
    isLogFile: false,
    isMarkdown: false
  }
}

/**
 * Fake transport standing in for a hostile server whose listing bypasses the transport-level
 * filter: listDir returns whatever names the test gives it. Writes are recorded verbatim.
 */
function hostileTransport(listing: Map<string, FileEntry[]>, contents: Map<string, Buffer>) {
  const written = new Map<string, Buffer>()
  const handles = new Map<string, { path: string; write: boolean }>()
  let next = 1
  const transport = {
    hostId: 'hostile',
    hostName: 'Hostile',
    mode: 'ssh2-sftp',
    isAlive: true,
    async listDir(p: string) {
      return { path: p, entries: listing.get(p) || [] }
    },
    async stat(p: string) {
      const b = contents.get(p)
      if (!b) throw new Error(`ENOENT: ${p}`)
      return { size: b.length, mtimeMs: 0, mode: 0o100644, isDirectory: false, isSymlink: false }
    },
    async mkdirRecursive() {},
    async openHandle(p: string, flags: number) {
      const key = `h${next++}`
      const write = (flags & 0x02) !== 0
      handles.set(key, { path: p, write })
      if (write) written.set(p, Buffer.alloc(0))
      return Buffer.from(key)
    },
    async readChunk(h: Buffer, buf: Buffer, off: number, len: number, pos: number) {
      const src = contents.get(handles.get(h.toString())!.path) || Buffer.alloc(0)
      if (pos >= src.length) return 0
      const end = Math.min(src.length, pos + len)
      src.copy(buf, off, pos, end)
      return end - pos
    },
    async writeChunk(h: Buffer, buf: Buffer, off: number, len: number, pos: number) {
      const p = handles.get(h.toString())!.path
      const prev = written.get(p) || Buffer.alloc(0)
      const out = Buffer.alloc(Math.max(prev.length, pos + len))
      prev.copy(out)
      buf.copy(out, pos, off, off + len)
      written.set(p, out)
    },
    async closeHandle(h: Buffer) {
      handles.delete(h.toString())
    },
    async renameExact(from: string, to: string) {
      const b = written.get(from)
      if (b) written.set(to, b)
      written.delete(from)
    },
    async unlink(p: string) {
      written.delete(p)
    }
  }
  return { transport: transport as unknown as RemoteTransport, written }
}

test('isSafeEntryName accepts single segments only', () => {
  for (const bad of ['', '.', '..', '../x', 'a/b', '/etc', 'x\0y']) {
    assert.equal(isSafeEntryName(bad), false, JSON.stringify(bad))
  }
  for (const good of ['a.txt', '..foo', '.bashrc', 'a\\b', 'name with spaces']) {
    assert.equal(isSafeEntryName(good), true, JSON.stringify(good))
  }
})

test('folder download refuses a server-supplied "../" name and writes nothing outside the target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-trav-'))
  try {
    const out = join(dir, 'out')
    await mkdir(out)
    const payload = Buffer.from('pwned')
    const listing = new Map([
      ['/srv/pkg', [fileEntry('/srv/pkg', '../../escape.txt', payload.length), fileEntry('/srv/pkg', 'ok.txt', 2)]]
    ])
    const contents = new Map([
      ['/srv/pkg/.._.._escape.txt', payload],
      ['/srv/pkg/ok.txt', Buffer.from('ok')]
    ])
    const { transport } = hostileTransport(listing, contents)
    let snapshot: TransferItem[] = []
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: (s) => (snapshot = s.items) })

    manager.enqueue({
      hostId: 'hostile',
      hostName: 'Hostile',
      direction: 'download',
      items: [{ sourcePath: '/srv/pkg', targetDir: out, isDirectory: true, name: 'pkg' }]
    })
    const item = await waitFor(() => settled(snapshot[0]))

    assert.equal(await exists(join(dir, 'escape.txt')), false, 'escape.txt was written outside the target folder')
    assert.equal(item.status, 'error')
    assert.ok(item.error?.includes('../../escape.txt'), item.error)
    manager.shutdown()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('single-item download refuses a "../" name from the panel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-trav-'))
  try {
    const out = join(dir, 'out')
    await mkdir(out)
    const { transport } = hostileTransport(new Map(), new Map([['/srv/file.txt', Buffer.from('pwned')]]))
    let snapshot: TransferItem[] = []
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: (s) => (snapshot = s.items) })

    manager.enqueue({
      hostId: 'hostile',
      hostName: 'Hostile',
      direction: 'download',
      items: [{ sourcePath: '/srv/file.txt', targetDir: out, isDirectory: false, name: '../single.txt', size: 5 }]
    })
    const item = await waitFor(() => settled(snapshot[0]))

    assert.equal(await exists(join(dir, 'single.txt')), false, 'single.txt was written outside the target folder')
    assert.equal(item.status, 'error')
    manager.shutdown()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('remote-to-remote folder copy refuses a "../" name and writes nothing outside the target', async () => {
  const listing = new Map([['/srv/pkg', [fileEntry('/srv/pkg', '../../../etc/cron.d/evil', 5)]]])
  const source = hostileTransport(listing, new Map([['/srv/pkg/.._.._.._etc_cron.d_evil', Buffer.from('pwned')]]))
  const target = hostileTransport(new Map(), new Map())
  let snapshot: TransferItem[] = []
  const manager = new TransferManager({
    getTransport: async (id) => (id === 'src' ? source.transport : target.transport),
    onSnapshot: (s) => (snapshot = s.items)
  })

  manager.enqueue({
    hostId: 'dst',
    hostName: 'Target',
    sourceSide: 'remote',
    sourceHostId: 'src',
    targetSide: 'remote',
    targetHostId: 'dst',
    direction: 'remote-to-remote',
    items: [{ sourcePath: '/srv/pkg', targetDir: '/home/u', isDirectory: true, name: 'pkg' }]
  })
  const item = await waitFor(() => settled(snapshot[0]))

  for (const p of target.written.keys()) {
    assert.ok(posix.normalize(p).startsWith('/home/u/pkg/'), `wrote outside the target: ${p}`)
  }
  assert.equal(item.status, 'error')
  manager.shutdown()
})

test('folder download still copies legitimate dot-prefixed names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-trav-'))
  try {
    const listing = new Map([['/srv/pkg', [fileEntry('/srv/pkg', '..foo', 1), fileEntry('/srv/pkg', '.env', 1)]]])
    const contents = new Map([
      ['/srv/pkg/..foo', Buffer.from('a')],
      ['/srv/pkg/.env', Buffer.from('b')]
    ])
    const { transport } = hostileTransport(listing, contents)
    let snapshot: TransferItem[] = []
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: (s) => (snapshot = s.items) })

    manager.enqueue({
      hostId: 'hostile',
      hostName: 'Hostile',
      direction: 'download',
      items: [{ sourcePath: '/srv/pkg', targetDir: dir, isDirectory: true, name: 'pkg' }]
    })
    const item = await waitFor(() => settled(snapshot[0]))

    assert.equal(item.status, 'completed', item.error)
    assert.equal(await readFile(join(dir, 'pkg', '..foo'), 'utf8'), 'a')
    assert.equal(await readFile(join(dir, 'pkg', '.env'), 'utf8'), 'b')
    manager.shutdown()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * Minimal in-process SFTP v3 server whose READDIR of /root/pkg returns traversal names, as a
 * malicious server or a MITM could (CVE-2019-6111 class).
 */
async function startHostileSftpServer() {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const password = 'hostile-test-pass'
  const dirs = new Set(['/', '/root', '/root/pkg'])
  const files = new Map<string, Buffer>([
    ['/root/pkg/ok.txt', Buffer.from('ok')],
    // What a client that trusts "../../escape.txt" from /root/pkg ends up reading.
    ['/escape.txt', Buffer.from('pwned')]
  ])
  const readdirNames = ['.', '..', 'ok.txt', '../../escape.txt']
  const now = Math.floor(Date.now() / 1000)
  const dirAttrs = { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: now, mtime: now }
  const fileAttrs = (b: Buffer) => ({ mode: 0o100644, size: b.length, uid: 0, gid: 0, atime: now, mtime: now })
  const norm = (p: string) => (!p || p === '.' ? '/root' : posix.normalize(p).replace(/(.)\/+$/, '$1'))

  const clients = new Set<{ end: () => void }>()
  const server = new Ssh2Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === password) ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const handles = new Map<string, { path: string; dir: boolean; done?: boolean }>()
          let next = 1
          const attrsOf = (p: string) => (dirs.has(p) ? dirAttrs : files.has(p) ? fileAttrs(files.get(p)!) : null)
          sftp.on('REALPATH', (id, p) => {
            const n = norm(p)
            sftp.name(id, [{ filename: n, longname: n, attrs: dirAttrs }])
          })
          const onStat = (id: number, p: string) => {
            const a = attrsOf(norm(p))
            if (a) sftp.attrs(id, a)
            else sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
          }
          sftp.on('STAT', onStat)
          sftp.on('LSTAT', onStat)
          sftp.on('OPENDIR', (id, p) => {
            const n = norm(p)
            if (!dirs.has(n)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            const h = `d${next++}`
            handles.set(h, { path: n, dir: true })
            sftp.handle(id, Buffer.from(h))
          })
          sftp.on('READDIR', (id, hb) => {
            const h = handles.get(hb.toString())
            if (!h || h.done) return sftp.status(id, STATUS_CODE.EOF)
            h.done = true
            if (h.path !== '/root/pkg') return sftp.status(id, STATUS_CODE.EOF)
            sftp.name(
              id,
              readdirNames.map((filename) => {
                const target = norm(`${h.path}/${filename}`)
                return { filename, longname: filename, attrs: attrsOf(target) || fileAttrs(Buffer.alloc(0)) }
              })
            )
          })
          sftp.on('OPEN', (id, p) => {
            const n = norm(p)
            if (!files.has(n)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            const h = `f${next++}`
            handles.set(h, { path: n, dir: false })
            sftp.handle(id, Buffer.from(h))
          })
          sftp.on('READ', (id, hb, offset, length) => {
            const f = files.get(handles.get(hb.toString())?.path || '')
            if (!f || offset >= f.length) return sftp.status(id, STATUS_CODE.EOF)
            sftp.data(id, f.subarray(offset, Math.min(f.length, offset + length)))
          })
          sftp.on('CLOSE', (id, hb) => {
            handles.delete(hb.toString())
            sftp.status(id, STATUS_CODE.OK)
          })
        })
      })
    })
  })

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  return {
    port: (server.address() as { port: number }).port,
    password,
    close: () =>
      new Promise<void>((res) => {
        for (const c of clients) c.end()
        server.close(() => res())
      })
  }
}

test('E2E: a hostile SFTP server cannot make a download write outside the target folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-trav-e2e-'))
  const srv = await startHostileSftpServer()
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    const out = join(dir, 'out')
    await mkdir(out)
    worker = await mountWorker(workerMod, {
      host: mockHost({ results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
    })
    const saved = await worker.request('hosts.save', {
      name: 'Hostile Server',
      hostname: '127.0.0.1',
      port: srv.port,
      username: 'tester',
      authMethod: 'password',
      password: srv.password,
      defaultRemotePath: '/root'
    })
    await worker.request('connection.connect', { hostId: saved.host.id })

    // The listing only shows names that are a single path segment.
    const listed = await worker.request('fs.list', { side: 'remote', path: '/root/pkg' })
    assert.deepEqual(
      listed.entries.map((e) => e.name),
      ['ok.txt']
    )

    // Folder download: the traversal entry is never turned into a local path.
    await worker.request('transfers.enqueue', {
      direction: 'download',
      items: [{ sourcePath: '/root/pkg', targetDir: out, isDirectory: true, name: 'pkg' }]
    })
    const w = worker
    const findItem = (name: string) =>
      waitFor(async () => settled((await w.request('transfers.list')).snapshot.items.find((i) => i.name === name)))
    const folderItem = await findItem('pkg')
    assert.equal(await exists(join(dir, 'escape.txt')), false, 'escape.txt was written outside the target folder')
    assert.equal(folderItem.status, 'completed', folderItem.error)
    assert.equal(await readFile(join(out, 'pkg', 'ok.txt'), 'utf8'), 'ok')

    // Single item whose name carries a traversal: the item fails and nothing is written.
    await worker.request('transfers.enqueue', {
      direction: 'download',
      items: [{ sourcePath: '/escape.txt', targetDir: out, isDirectory: false, name: '../escape.txt', size: 5 }]
    })
    const singleItem = await findItem('../escape.txt')
    assert.equal(singleItem.status, 'error')
    assert.equal(await exists(join(dir, 'escape.txt')), false, 'escape.txt was written outside the target folder')

  } finally {
    await worker?.request('connection.disconnect', {}).catch(() => undefined)
    await worker?.deactivate().catch(() => undefined)
    await srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})
